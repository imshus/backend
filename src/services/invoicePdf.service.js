/**
 * Where an invoice PDF is made.
 *
 * "local" renders it here with Liquid and headless Chrome
 * (invoicePdfLocal.service) and is the default: no fee per document, no
 * third party holding our customers' invoices, and nothing to be down.
 * "pdfmonkey" is the hosted service we used before, kept behind
 * PDF_RENDERER so a server can fall back without a deploy.
 *
 * Both expose the same two calls, so nothing else in the invoice flow knows
 * or cares which one answered.
 */

const config = require('../config/env');

// Required by name, so a server rendering locally never loads the PDFMonkey
// wrapper — and never warns about the API key it does not need.
const renderer =
  config.pdfRenderer === 'pdfmonkey'
    ? require('./pdfmonkey.service')
    : require('./invoicePdfLocal.service');

const generateInvoicePdf = (payload, filename) => renderer.generateInvoicePdf(payload, filename);
const getDownloadUrl = (docId) => renderer.getDownloadUrl(docId);

module.exports = { generateInvoicePdf, getDownloadUrl, rendererName: config.pdfRenderer };
