/**
 * The invoice PDF, rendered here instead of at PDFMonkey.
 *
 * The same Liquid template the on-screen preview uses is filled in-process
 * (liquidjs) and printed by headless Chrome (puppeteer) — both open source,
 * both running on our own server. Nothing about the invoice leaves the
 * machine, there is no per-document fee, and no third party has to be up for
 * a shop to bill a customer (owner, 3 Dec 2026).
 *
 * It answers the same two calls PDFMonkey's wrapper did —
 * `generateInvoicePdf(payload, filename)` and `getDownloadUrl(docId)` — and
 * hands back a signed, expiring link on our own host, so the rest of the
 * invoice flow (the Redis warm-up, the printed QR code) is unchanged.
 */

const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { Liquid } = require('liquidjs');

const config = require('../config/env');

const TEMPLATE_DIR = path.join(__dirname, '..', '..', 'templates');
const TEMPLATES = {
  invoice: path.join(TEMPLATE_DIR, 'invoice-pdfmonkey.html'),
  eInvoice: path.join(TEMPLATE_DIR, 'invoice-einvoice-pdfmonkey.html'),
};

/**
 * The renderer's settings, with the defaults written out.
 *
 * Read through a getter rather than at import: a test that stands a cut-down
 * config in for the real one should not have to know this module exists to
 * load the controller.
 */
const DEFAULTS = Object.freeze({
  dir: '',
  chromePath: '',
  urlTtlSeconds: 86_400,
  timeoutMs: 60_000,
});
const settings = () => ({ ...DEFAULTS, ...(config.invoicePdfLocal || {}) });

const storageDir = () => {
  const configured = settings().dir;
  return configured ? path.resolve(configured) : path.join(__dirname, '..', '..', 'data', 'invoices');
};

const liquid = new Liquid();

/** A document id is ours to mint: 32 hex, the shape the invoice record held. */
const newDocId = () => crypto.randomBytes(16).toString('hex');

const isDocId = (value) => /^[a-f0-9]{32}$/.test(String(value || ''));

const pdfPathFor = (docId) => path.join(storageDir(), `${docId}.pdf`);

/**
 * The link's signature. Derived from the access secret with a label of its
 * own, so a download link is not a token for anything else.
 */
function sign(docId, expiresAt) {
  return crypto
    .createHmac('sha256', `invoice-pdf:${config.jwt.accessSecret}`)
    .update(`${docId}.${expiresAt}`)
    .digest('hex');
}

/** True when this link is for this document and has not run out. */
function verifyLink(docId, expiresAt, signature) {
  if (!isDocId(docId)) return false;
  const exp = Number(expiresAt);
  if (!Number.isFinite(exp) || exp * 1000 < Date.now()) return false;
  const expected = Buffer.from(sign(docId, exp), 'utf8');
  const given = Buffer.from(String(signature || ''), 'utf8');
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

/** A link valid for the configured window, on our own public address. */
function linkFor(docId) {
  const expiresAt = Math.floor(Date.now() / 1000) + settings().urlTtlSeconds;
  const signature = sign(docId, expiresAt);
  return `${config.publicBaseUrl}/api/v1/invoices/file/${docId}?exp=${expiresAt}&sig=${signature}`;
}

/** The template a payload renders through: e-invoice when it carries an IRN. */
function templateFor(payload) {
  return String(payload?.irn || '').trim() ? TEMPLATES.eInvoice : TEMPLATES.invoice;
}

// One browser for the process, started on the first invoice and reused.
// Chrome takes about a second to start and a hundred megabytes to sit there,
// which is worth paying once rather than per invoice.
let browserPromise = null;

async function getBrowser() {
  // Required lazily: a server that renders no invoice (a test run, a worker)
  // should not have to have Chrome installed to boot.
  const puppeteer = require('puppeteer');
  if (browserPromise) {
    const existing = await browserPromise.catch(() => null);
    if (existing?.connected) return existing;
    browserPromise = null;
  }
  browserPromise = puppeteer.launch({
    headless: true,
    executablePath: settings().chromePath || undefined,
    // --no-sandbox: the container runs as a single trusted user and the only
    // HTML Chrome is ever given is our own template.
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--font-render-hinting=none'],
  });
  try {
    const browser = await browserPromise;
    browser.on('disconnected', () => {
      browserPromise = null;
    });
    return browser;
  } catch (err) {
    browserPromise = null;
    throw new Error(
      `Could not start headless Chrome (${err.message}). Run "npx puppeteer browsers install chrome" ` +
        'on the server, or set PDF_CHROME_PATH to a Chrome or Edge executable.',
    );
  }
}

async function closeBrowser() {
  if (!browserPromise) return;
  const browser = await browserPromise.catch(() => null);
  browserPromise = null;
  await browser?.close().catch(() => {});
}

/**
 * The filled template as a PDF buffer: A4 at the margins the template's own
 * `@page` rule asks for, backgrounds printed, web fonts waited for.
 */
async function htmlToPdf(html) {
  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    page.setDefaultTimeout(settings().timeoutMs);
    page.on('pageerror', (err) => console.warn('[InvoicePDF] template script error:', err.message));
    page.on('requestfailed', (req) =>
      console.warn('[InvoicePDF] asset failed:', req.url().slice(0, 120), req.failure()?.errorText),
    );
    await page.emulateMediaType('print');
    await page.setContent(html, {
      waitUntil: ['load', 'networkidle0'],
      timeout: settings().timeoutMs,
    });
    await page.evaluate(async () => {
      if (document.fonts?.ready) await document.fonts.ready;
    });
    const pdf = await page.pdf({
      format: 'A4',
      printBackground: true,
      // The template declares "@page { size: A4; margin: 8mm }"; honouring it
      // is what keeps this byte-for-byte the document the preview showed.
      preferCSSPageSize: true,
      timeout: settings().timeoutMs,
    });
    return Buffer.from(pdf);
  } finally {
    await page.close().catch(() => {});
  }
}

/**
 * Renders an invoice and stores it.
 *
 * @param {object} payload  the same object the template was always given
 * @param {string} filename what the shop sees when it saves the file
 * @returns {Promise<{ downloadUrl: string, docId: string }>}
 */
async function generateInvoicePdf(payload, filename) {
  const templatePath = templateFor(payload);
  console.info('[InvoicePDF] rendering', {
    filename,
    template: path.basename(templatePath),
  });

  const template = await fsp.readFile(templatePath, 'utf8');
  const html = await liquid.parseAndRender(template, payload || {});
  const pdf = await htmlToPdf(html);
  if (!pdf.length || pdf.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new Error('The renderer produced something that is not a PDF');
  }

  const docId = newDocId();
  await fsp.mkdir(storageDir(), { recursive: true });
  await fsp.writeFile(pdfPathFor(docId), pdf);
  await fsp.writeFile(
    path.join(storageDir(), `${docId}.json`),
    JSON.stringify({ filename: String(filename || 'invoice.pdf'), createdAt: new Date().toISOString() }),
  );

  return { downloadUrl: linkFor(docId), docId };
}

/**
 * A currently-valid link to an invoice rendered earlier — what the printed
 * QR code needs, long after the link in the invoice record went stale.
 */
async function getDownloadUrl(docId) {
  if (!isDocId(docId)) throw new Error(`Not an invoice document id: ${docId}`);
  try {
    await fsp.access(pdfPathFor(docId), fs.constants.R_OK);
  } catch {
    throw new Error(`No stored PDF for document ${docId}`);
  }
  return linkFor(docId);
}

/** The stored file and the name it was saved under, for the download route. */
async function readStoredPdf(docId) {
  if (!isDocId(docId)) return null;
  let pdf;
  try {
    pdf = await fsp.readFile(pdfPathFor(docId));
  } catch {
    return null;
  }
  let filename = 'invoice.pdf';
  try {
    const meta = JSON.parse(await fsp.readFile(path.join(storageDir(), `${docId}.json`), 'utf8'));
    if (meta?.filename) filename = String(meta.filename);
  } catch {
    // The sidecar is a convenience; the PDF itself is the document.
  }
  return { pdf, filename };
}

module.exports = {
  generateInvoicePdf,
  getDownloadUrl,
  readStoredPdf,
  verifyLink,
  closeBrowser,
  storageDir,
};
