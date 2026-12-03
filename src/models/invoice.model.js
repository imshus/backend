const mongoose = require('mongoose');

const lineItemSchema = new mongoose.Schema({
  description: { type: String, required: true },
  note: { type: String, default: '' },
  qty: { type: Number, required: true },
  price: { type: Number, required: true },
  amount: { type: Number, required: true },
  // What the line was registered as: the HSN printed beside it, its unit
  // quantity code (GMS, CTS, OTH), any discount off Qty × Price, and its own
  // tax. Absent on invoices issued before these were kept.
  kind: { type: String, default: '' },
  hsn: { type: String, default: '' },
  qty_unit: { type: String, default: '' },
  uqc: { type: String, default: '' },
  gross_amount: { type: Number, default: 0 },
  discount: { type: Number, default: 0 },
  cgst_amount: { type: Number, default: 0 },
  sgst_amount: { type: Number, default: 0 },
  igst_amount: { type: Number, default: 0 },
}, { _id: false });

// One piece a cart invoice bills, as the cart listed it: its name, tag and
// MRP, and the wishlist item and scan it came from when the app said. The
// invoice's figures are its lines; these only say which pieces they were.
const pieceSchema = new mongoose.Schema({
  itemName: { type: String, default: '' },
  tagCode: { type: String, default: '' },
  mrp: { type: Number, default: 0 },
  wishlistItemId: { type: String, default: '' },
  scanId: { type: String, default: '' },
}, { _id: false });

const invoiceSchema = new mongoose.Schema({
  businessId: {
    type: mongoose.Schema.Types.ObjectId,
    required: true,
    index: true,
  },
  // Unique within the business (see the compound index below): every shop
  // counts its own invoices from 00001 each day.
  invoiceNumber: {
    type: String,
    required: true,
  },
  // The account that issued it. An employee sees only their own invoices;
  // the owner sees the shop's.
  userId: {
    type: String,
    default: null,
    index: true,
  },

  // Company (auto-populated from business profile)
  companyName: { type: String, default: '' },
  companyAddress: { type: String, default: '' },
  gstinNumber: { type: String, default: '' },

  // Customer (from form)
  customerName: { type: String, default: '' },
  customerAddress: { type: String, default: '' },
  customerPhone: { type: String, default: '' },
  customerEmail: { type: String, default: '' },
  customerGstin: { type: String, default: '' },
  customerPan: { type: String, default: '' },

  // Invoice metadata
  invoiceDate: { type: String, required: true },
  // "Delhi (07)": the buyer GSTIN's state, or the shop's own for a walk-in.
  placeOfSupply: { type: String, default: '' },
  placeOfSupplyCode: { type: String, default: '' },
  transport: { type: String, default: '' },

  // Billing
  lineItems: { type: [lineItemSchema], default: [] },
  subtotal: { type: Number, required: true },
  gstRate: { type: Number, required: true },
  gstAmount: { type: Number, required: true },
  // The heads, each the sum of the line taxes, and the rupee round-off.
  cgstAmount: { type: Number, default: 0 },
  sgstAmount: { type: Number, default: 0 },
  igstAmount: { type: Number, default: 0 },
  roundedOff: { type: Number, default: 0 },
  grandTotal: { type: Number, required: true },
  // How many pieces the invoice bills, for Settings -> History -> Checkout
  // history ("Cart · 2 items"), which lists invoices without their lines.
  // Absent on invoices issued before it was kept: unknown, not zero.
  pieceCount: { type: Number },
  // The pieces a cart invoice bills (Wishlist -> Add to cart -> Generate
  // Invoice), one per piece; pieceCount is then their number. Absent on an
  // invoice billed without a cart, and on every one issued before it.
  pieces: { type: [pieceSchema], default: undefined },
  // True on an invoice generated from the Wishlist cart: Checkout history
  // lists only these (the owner's call). Absent on every other invoice.
  fromCart: { type: Boolean },
  amountInWords: { type: String, default: '' },
  termsAndConditions: { type: String, default: '' },

  // PDF
  pdfUrl: { type: String, default: null },
  // The document this server rendered; getDownloadUrl re-signs a link to it.
  pdfDocId: { type: String, default: null },
  pdfStatus: {
    type: String,
    enum: ['pending', 'generating', 'success', 'failure'],
    default: 'pending',
  },

  // Government e-invoice (IRP) registration, attempted for B2B invoices when
  // e-invoicing is switched on. A failure never blocks the invoice itself.
  eInvoiceStatus: {
    type: String,
    // TEST: a specimen band was printed; nothing was registered with the IRP.
    enum: ['NOT_ATTEMPTED', 'GENERATED', 'TEST', 'FAILED'],
    default: 'NOT_ATTEMPTED',
  },
  irn: { type: String, default: '' },
  eInvoiceAckNo: { type: String, default: '' },
  eInvoiceAckDt: { type: String, default: '' },
  eInvoiceError: { type: String, default: '' },
  eInvoiceAt: { type: Date, default: null },

  // The last time the PDF was emailed over SMTP, and to whom.
  emailedTo: { type: String, default: '' },
  emailedAt: { type: Date, default: null },

  // Unguessable id encoded into the invoice QR code. Anyone holding the
  // printed invoice can fetch the PDF with it, so it is random rather than
  // derived from the invoice number, and it is never reused.
  publicToken: {
    type: String,
    default: null,
    unique: true,
    sparse: true,
    index: true,
  },
}, {
  timestamps: true,
  collection: 'invoices',
});

invoiceSchema.index({ businessId: 1, invoiceNumber: 1 }, { unique: true });
// The lists' order with its tie-break (GET /invoices, and Checkout history,
// historyPage): an employee's own, and the owner's whole shop. The first
// replaces { businessId, userId, createdAt }, which it covers; startup's
// Invoice.syncIndexes (userScope.service) swaps them.
invoiceSchema.index({ businessId: 1, userId: 1, createdAt: -1, _id: -1 });
invoiceSchema.index({ businessId: 1, createdAt: -1, _id: -1 });
// Checkout history's: the same order over the Wishlist carts alone.
invoiceSchema.index({ businessId: 1, userId: 1, fromCart: 1, createdAt: -1, _id: -1 });
invoiceSchema.index({ businessId: 1, fromCart: 1, createdAt: -1, _id: -1 });

module.exports = mongoose.model('Invoice', invoiceSchema);
