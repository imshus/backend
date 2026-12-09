const crypto = require('crypto');
const config = require('../config/env');
const { toPaise, paiseToRupees } = require('../utils/money');
const { computeInvoiceFigures, placeOfSupplyFor, stateName } = require('./invoiceMath');

/**
 * Government e-invoice band on B2B invoices.
 *
 * Live registration with the IRP went through Sandbox (sandbox.co.in) and
 * was removed with it (Dec 2026, owner's call): there is no IRP provider on
 * the server now, so a shop set to 'live' gets no band at all — never a
 * specimen standing in for a real IRN. Test mode (the default) still prints
 * the specimen band, which says in words that nothing was registered.
 *
 * buildInv01 (the NIC INV-01 document) is kept: it is provider-neutral and
 * pins the invoice figures in tests, ready for any future IRP provider.
 */
const toTwo = (value) => Number(Number(value || 0).toFixed(2));

// ── Credential encryption ─────────────────────────────────────────────
// AES-256-GCM under a key derived from EINVOICE_CRED_KEY. The stored shape
// is iv:tag:ciphertext, hex. The password never leaves the server and no
// API returns it.

const credKey = () => {
  const secret = String(config.einvoice.credKey || '');
  if (!secret) return null;
  return crypto.createHash('sha256').update(secret).digest();
};

function encryptCredential(plain) {
  const key = credKey();
  if (!key) throw new Error('EINVOICE_CRED_KEY_MISSING');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${enc.toString('hex')}`;
}

function decryptCredential(stored) {
  const key = credKey();
  if (!key || !stored) return '';
  const [ivHex, tagHex, dataHex] = String(stored).split(':');
  if (!ivHex || !tagHex || !dataHex) return '';
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf8');
}

/** The last 6-digit run in a free-text address; Indian PIN codes never start with 0. */
function extractPincode(address) {
  const matches = String(address || '').match(/\b[1-9]\d{5}\b/g);
  return matches ? matches[matches.length - 1] : '';
}

/** DD/MM/YYYY from the invoice's printed DD-MM-YYYY date. */
function toNicDate(invoiceDate) {
  const parts = String(invoiceDate || '').split('-');
  return parts.length === 3 ? `${parts[0]}/${parts[1]}/${parts[2]}` : String(invoiceDate || '');
}

/** 'live' was IRP registration (removed with Sandbox); anything else is test. */
function resolveMode(business) {
  return business?.eInvoiceMode === 'live' ? 'live' : 'test';
}

/**
 * Whether this document gets the specimen e-invoice band: test mode and the
 * shop's own GSTIN. A shop set to 'live' gets none — there is no IRP to
 * register with, and a specimen must never stand in for a real IRN.
 */
function isEligible(business, payload) {
  const sellerGstin = String(business?.gstNumber || payload?.gstin_number || '').trim();
  if (!sellerGstin) return false;
  // The specimen stands in the account's own registered details wherever
  // the buyer's are missing.
  return resolveMode(business) === 'test';
}

/**
 * The specimen band for test mode: a deterministic dummy IRN in the real
 * 64-hex shape, a dummy acknowledgement, and a QR whose payload says in
 * plain words that nothing was registered — so a scan of it can never be
 * mistaken for a government-signed one.
 */
function generateTestEInvoice(payload, business) {
  const invoiceNumber = String(payload.invoice_number || '');
  // The account's registered GSTIN is the seller; without a buyer GSTIN the
  // specimen carries the account's own again, so the band is never blank.
  const gstin = String(business?.gstNumber || payload.gstin_number || '').toUpperCase();
  const buyerGstin = String(payload.customer_gstin || '').trim().toUpperCase() || gstin;
  const digest = crypto.createHash('sha256').update(`TEST|${gstin}|${invoiceNumber}`).digest('hex');
  const today = new Date();
  const dd = String(today.getDate()).padStart(2, '0');
  const mm = String(today.getMonth() + 1).padStart(2, '0');
  return {
    irn: digest,
    ackNo: String(parseInt(digest.slice(0, 12), 16)).padStart(15, '0').slice(0, 15),
    ackDt: `${dd}-${mm}-${today.getFullYear()}`,
    signedQr: [
      'MRPSCAN TEST E-INVOICE',
      'NOT REGISTERED WITH THE GOVERNMENT IRP',
      `Invoice ${invoiceNumber}`,
      `Seller ${gstin}`,
      `Buyer ${buyerGstin}`,
      `Total ${payload.grand_total}`,
    ].join(' | '),
    test: true,
  };
}

const nicText = (value, max, fallback) => {
  const text = String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
  return text.length >= 3 ? text : fallback;
};

/** A six-digit Indian PIN as a number, or undefined (the field is then left out). */
const nicPin = (value) => {
  const pin = String(value || '').trim();
  return /^[1-9]\d{5}$/.test(pin) ? Number(pin) : undefined;
};

/** An address as Addr1 and, when longer than a hundred characters, Addr2. */
const nicAddress = (address, fallback) => {
  const text = String(address || '').replace(/\s+/g, ' ').trim();
  if (!text) return { Addr1: fallback };
  if (text.length <= 100) return { Addr1: text };
  // Break at the last comma or space that keeps Addr1 within 100.
  const cut = Math.max(text.lastIndexOf(',', 100), text.lastIndexOf(' ', 100));
  const at = cut > 0 ? cut : 100;
  return {
    Addr1: text.slice(0, at).replace(/[,\s]+$/, ''),
    Addr2: text.slice(at).replace(/^[,\s]+/, '').slice(0, 100),
  };
};

/** Drops undefined fields, so an unknown optional value is absent rather than 0. */
const compact = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined));

/**
 * The NIC INV-01 document, built from the exact payload the PDF template
 * renders, through the same figures function (services/invoiceMath.js), so
 * the registered figures and the printed figures cannot drift:
 *
 *  - each item's CGST, SGST and IGST is its own line tax, and ValDtls'
 *    heads are the sums of the items', which are the heads printed
 *  - TotAmt is Qty × UnitPrice; a line billed below its list price carries
 *    the difference as Discount, and AssAmt = TotAmt − Discount is the amount
 *    printed
 *  - RndOffAmt is the printed Rounded Off, so AssVal + the heads + RndOffAmt
 *    is TotInvVal to the paisa
 *  - HSN is the code printed on the line, Unit its UQC (GMS for grams, CTS
 *    for carats, OTH for labour), and Pos the printed place of supply
 */
function buildInv01(payload, business) {
  // The registered GSTIN from the business record is the e-invoice identity;
  // the payload copy (also profile-sourced) only fills in if it is missing.
  const sellerGstin = String(business?.gstNumber || payload.gstin_number || '').trim().toUpperCase();
  const buyerGstin = String(payload.customer_gstin || '').trim().toUpperCase();
  const sellerStateCode = sellerGstin.slice(0, 2);
  const buyerStateCode = buyerGstin.slice(0, 2);

  const intraState = typeof payload.is_intra_state === 'boolean'
    ? payload.is_intra_state
    : toTwo(payload.cgst_amount) > 0 || toTwo(payload.sgst_amount) > 0;
  const figures = computeInvoiceFigures({
    lineItems: payload.line_items || [],
    gstRate: payload.gst_rate,
    intraState,
  });
  const rupees = paiseToRupees;

  const items = figures.lines.map((line) => compact({
    SlNo: String(line.index),
    PrdDesc: String(line.item.description || 'Jewellery').slice(0, 300),
    IsServc: 'N',
    HsnCd: line.hsn,
    Qty: line.billedQty,
    Unit: line.uqc,
    UnitPrice: line.unitPrice,
    TotAmt: rupees(line.grossPaise),
    Discount: line.discountPaise > 0 ? rupees(line.discountPaise) : undefined,
    AssAmt: rupees(line.amountPaise),
    GstRt: figures.gstRate,
    CgstAmt: rupees(line.cgstPaise),
    SgstAmt: rupees(line.sgstPaise),
    IgstAmt: rupees(line.igstPaise),
    TotItemVal: rupees(line.amountPaise + line.cgstPaise + line.sgstPaise + line.igstPaise),
  }));

  // The grand total printed. RndOffAmt is what takes the items to it: the
  // printed Rounded Off, within ±50 paise.
  const itemsTotalPaise = figures.subtotalPaise + figures.gstPaise;
  const totalPaise = payload.grand_total !== undefined && payload.grand_total !== null
    ? toPaise(payload.grand_total)
    : figures.grandPaise;

  // Place of supply: the state printed on the invoice (the buyer GSTIN's for
  // a B2B sale), with its name as the buyer's location.
  const posCode = String(payload.place_of_supply_code || '').trim()
    || placeOfSupplyFor({ customerGstin: buyerGstin, business }).code;
  const posName = stateName(posCode);
  const sellerStateName = stateName(sellerStateCode);

  return {
    Version: '1.1',
    TranDtls: { TaxSch: 'GST', SupTyp: 'B2B', RegRev: payload.reverse_charge === 'Y' ? 'Y' : 'N' },
    DocDtls: { Typ: 'INV', No: String(payload.invoice_number || ''), Dt: toNicDate(payload.invoice_date) },
    SellerDtls: compact({
      Gstin: sellerGstin,
      LglNm: nicText(business?.legalName || payload.company_name, 100, sellerGstin),
      TrdNm: business?.tradeName ? String(business.tradeName).trim().slice(0, 100) || undefined : undefined,
      ...nicAddress(payload.company_address || business?.address, sellerStateName || sellerGstin),
      Loc: nicText(business?.stateName || sellerStateName, 50, sellerStateName || sellerGstin),
      Pin: nicPin(business?.pincode) ?? nicPin(extractPincode(payload.company_address)),
      Stcd: sellerStateCode,
    }),
    BuyerDtls: compact({
      Gstin: buyerGstin,
      // A name under three characters still identifies the party with its GSTIN.
      LglNm: nicText(payload.customer_name, 100, `${String(payload.customer_name || '').trim()} ${buyerGstin}`.trim()),
      Pos: posCode,
      ...nicAddress(payload.customer_address, posName || buyerGstin),
      Loc: posName || nicText(payload.customer_address, 50, buyerGstin),
      // Optional for a buyer: left out unless the address carries a real PIN.
      Pin: nicPin(extractPincode(payload.customer_address)),
      Stcd: buyerStateCode,
    }),
    ItemList: items,
    ValDtls: {
      AssVal: rupees(figures.subtotalPaise),
      CgstVal: rupees(figures.cgstPaise),
      SgstVal: rupees(figures.sgstPaise),
      IgstVal: rupees(figures.igstPaise),
      RndOffAmt: rupees(totalPaise - itemsTotalPaise),
      TotInvVal: rupees(totalPaise),
    },
  };
}

module.exports = {
  isEligible,
  resolveMode,
  buildInv01,
  extractPincode,
  encryptCredential,
  decryptCredential,
  generateTestEInvoice,
};
