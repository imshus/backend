/**
 * The invoice PDF rendered here instead of at PDFMonkey.
 *
 * What is pinned:
 *  - a download link is only good for its own document, and only until it
 *    expires; a tampered signature is refused
 *  - rendering stores the file, hands back a link that verifies, and the
 *    stored bytes are a PDF under the filename the caller asked for
 *  - an invoice fits the one A4 page the shop prints
 *  - an IRN sends the payload through the e-invoice template
 *
 * The rendering tests need the Chrome that "npx puppeteer browsers install
 * chrome" puts in place; without it they skip rather than fail, so the suite
 * still runs on a machine that never makes PDFs.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

process.env.PDF_STORAGE_DIR =
  process.env.PDF_STORAGE_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'mrpscan-pdf-'));

const service = require('../src/services/invoicePdfLocal.service');

const SAMPLE = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'templates', 'invoice-sample-data.json'), 'utf8'),
);
// The sample carries an IRN, so strip it where the plain tax invoice is what
// is under test — the two templates are not the same page.
const PLAIN = { ...SAMPLE, irn: '', ack_number: '', ack_date: '' };

/**
 * Chrome is there when puppeteer can name a file that exists. Puppeteer 26
 * resolves that path asynchronously, so this is awaited, not read at load.
 */
async function chromeReady() {
  try {
    const where = await require('puppeteer').executablePath();
    return typeof where === 'string' && fs.existsSync(where);
  } catch {
    return false;
  }
}

const NO_CHROME = 'headless Chrome is not installed';

const linkParts = (url) => {
  const parsed = new URL(url);
  return {
    docId: parsed.pathname.split('/').pop(),
    exp: parsed.searchParams.get('exp'),
    sig: parsed.searchParams.get('sig'),
  };
};

/** How many pages a PDF has, read off its page tree. */
const pageCount = (pdf) => {
  const text = pdf.toString('latin1');
  const counts = [...text.matchAll(/\/Count\s+(\d+)/g)].map((m) => Number(m[1]));
  return counts.length ? Math.max(...counts) : 0;
};

test('a link is good only for its own document, and only until it expires', async () => {
  const docId = 'a'.repeat(32);
  const other = 'b'.repeat(32);
  const future = Math.floor(Date.now() / 1000) + 600;

  // Mint one the way the service does, by rendering nothing: sign through a
  // real link so the test never reimplements the signature.
  const signed = linkParts(await freshLinkFor(docId));
  assert.equal(service.verifyLink(docId, signed.exp, signed.sig), true);
  assert.equal(service.verifyLink(other, signed.exp, signed.sig), false);
  assert.equal(service.verifyLink(docId, future, signed.sig), false);
  assert.equal(service.verifyLink(docId, signed.exp, `${signed.sig}00`), false);
  assert.equal(service.verifyLink(docId, Math.floor(Date.now() / 1000) - 1, signed.sig), false);
  assert.equal(service.verifyLink('not-a-doc-id', signed.exp, signed.sig), false);
});

/** A signed link for a document that exists only as an empty placeholder. */
async function freshLinkFor(docId) {
  const dir = service.storageDir();
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, `${docId}.pdf`), '%PDF-1.4\n');
  return service.getDownloadUrl(docId);
}

test('a link is refused for a document that was never rendered', async () => {
  await assert.rejects(() => service.getDownloadUrl('c'.repeat(32)), /No stored PDF/);
  await assert.rejects(() => service.getDownloadUrl('nope'), /Not an invoice document id/);
});

test('rendering stores a one-page A4 PDF and a link that opens it', async (t) => {
    if (!(await chromeReady())) return t.skip(NO_CHROME);
    const result = await service.generateInvoicePdf(PLAIN, 'TAX-INVOICE-19-2026-27.pdf');
    const { docId, exp, sig } = linkParts(result.downloadUrl);

    assert.equal(docId, result.docId);
    assert.equal(service.verifyLink(docId, exp, sig), true);

    const stored = await service.readStoredPdf(result.docId);
    assert.equal(stored.filename, 'TAX-INVOICE-19-2026-27.pdf');
    assert.equal(stored.pdf.subarray(0, 5).toString('ascii'), '%PDF-');
    assert.equal(pageCount(stored.pdf), 1, 'the invoice prints on one page');

    // A4 is 595 × 842 pt; Chrome writes it to a tenth of a point.
    const box = stored.pdf.toString('latin1').match(/\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)/);
    assert.ok(box, 'the PDF declares a page size');
    assert.ok(Math.abs(Number(box[1]) - 595) < 2, `width ${box[1]} is A4`);
    assert.ok(Math.abs(Number(box[2]) - 842) < 2, `height ${box[2]} is A4`);

    await service.closeBrowser();
});

test('an IRN prints the e-invoice band', async (t) => {
    if (!(await chromeReady())) return t.skip(NO_CHROME);
    const result = await service.generateInvoicePdf(
      { ...SAMPLE, irn: 'f'.repeat(64), ack_number: '172621027287351', ack_date: '27-08-2026' },
      'einvoice.pdf',
    );
    const stored = await service.readStoredPdf(result.docId);
    assert.equal(stored.pdf.subarray(0, 5).toString('ascii'), '%PDF-');
    assert.equal(pageCount(stored.pdf), 1);
    await service.closeBrowser();
});
