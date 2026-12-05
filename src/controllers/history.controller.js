const mongoose = require('mongoose');
const { sendSuccess } = require('../utils/apiResponse');
const scanHistory = require('../services/scanHistory.service');
const wishlistHistory = require('../services/wishlistHistory.service');
const checkoutHistory = require('../services/checkoutHistory.service');
const estimateHistory = require('../services/estimateHistory.service');
const { InvalidCursorError } = require('../services/historyPage');
const { historyAccessFor } = require('../services/historyAccess.service');

/**
 * Settings -> History: Tag scan history, Wishlist history, Checkout
 * history and Estimates, each a list (newest first, paged by ?limit=30&before=<cursor>)
 * and a page per line. The owner sees the shop's, an employee their own (the
 * rule GET /invoices keeps); a line the session may not see is a 404, as one
 * that does not exist.
 */

const unauthorized = (res) =>
  res.status(401).json({ success: false, error: 'UNAUTHORIZED', message: 'Unauthorized' });

const notFound = (res, message) =>
  res.status(404).json({ success: false, error: 'NOT_FOUND', message });

const forbidden = (res) =>
  res.status(403).json({
    success: false,
    error: 'FORBIDDEN',
    message: 'This history is not shared with your account.',
  });

/**
 * The session as the history services should read it: an employee whose
 * owner gave them all employees' history is scoped like the owner
 * (userScope.ownWorkFilter reads `seesAllWork`); everyone else is
 * unchanged. Returns null when the list itself is not theirs to see.
 */
const scopedUser = async (req, list) => {
  const access = await historyAccessFor(req.user);
  if (!access[list]) return null;
  return access.seesAllWork ? { ...req.user, seesAllWork: true } : req.user;
};

const hasShop = (req) => mongoose.isValidObjectId(String(req.user?.businessId || ''));

/**
 * A list handler: `list(user, { limit, before })` answers
 * { items, nextCursor }. A cursor this server did not hand out is a 400.
 */
const listHandler = (list, which) => async (req, res, next) => {
  try {
    if (!hasShop(req)) return unauthorized(res);
    const user = await scopedUser(req, which);
    if (!user) return forbidden(res);
    const page = await list(user, { limit: req.query?.limit, before: req.query?.before });
    sendSuccess(res, page);
  } catch (err) {
    if (err instanceof InvalidCursorError) {
      return res.status(400).json({ success: false, error: err.code, message: err.message });
    }
    next(err);
  }
};

/** A one-line handler: `get(user, id)` answers the line, or null for a 404. */
const itemHandler = (get, param, missing, which) => async (req, res, next) => {
  try {
    if (!hasShop(req)) return unauthorized(res);
    // A list the employee may not see answers 404 for its lines, as a line
    // they may not see already does.
    const user = await scopedUser(req, which);
    if (!user) return notFound(res, missing);
    const item = await get(user, req.params[param]);
    if (!item) return notFound(res, missing);
    sendSuccess(res, { item });
  } catch (err) {
    next(err);
  }
};

// GET /history/scans: { items: [{ id, scanId, itemName, tagCode, finalMRP, status, createdAt }], nextCursor }
const getScanHistory = listHandler(scanHistory.listScans, 'scans');
// GET /history/scans/:scanId: { item: { scanId, itemName, tagCode, finalMRP, status, createdAt, updatedAt, details, pricing } }
const getScanHistoryItem = itemHandler(scanHistory.getScan, 'scanId', 'Scan not found in history', 'scans');

// GET /history/wishlist: { items: [{ id, itemName, tagCode, mrp, createdAt }], nextCursor }
const getWishlistHistory = listHandler(wishlistHistory.listWishlist, 'wishlist');
// GET /history/wishlist/:id: { item: { id, ..., snapshot } }
const getWishlistHistoryItem = itemHandler(wishlistHistory.getWishlistEntry, 'id', 'Wishlist entry not found in history', 'wishlist');

// GET /history/checkouts: { items: [{ id, invoiceNumber, pieceCount, pieces, grandTotal, createdAt }], nextCursor }
const getCheckoutHistory = listHandler(checkoutHistory.listCheckouts, 'checkouts');
// GET /history/checkouts/:id: { item: { ..., customerName } }
const getCheckoutHistoryItem = itemHandler(checkoutHistory.getCheckout, 'id', 'Checkout not found in history', 'checkouts');

// GET /history/estimates: { items: [{ id, scanId, itemName, tagCode, pieceCount, total, createdAt }], nextCursor }
const getEstimateHistory = listHandler(estimateHistory.listEstimates, 'estimates');
// GET /history/estimates/:id: { item: { ..., breakdown, pieces } }
const getEstimateHistoryItem = itemHandler(estimateHistory.getEstimate, 'id', 'Estimate not found in history', 'estimates');

/**
 * POST /history/estimates: the app records an Estimated Invoice it just
 * sent out (shared, downloaded, emailed or printed). Any signed-in account
 * of the shop may record its own; a repeat of the same estimate is a no-op.
 * Body: { estimateKey, total, scanId?, itemName?, tagCode?, breakdown?, pieces? }.
 */
const recordEstimate = async (req, res, next) => {
  try {
    if (!hasShop(req)) return unauthorized(res);
    const result = await estimateHistory.recordEstimate(req.user, req.body || {});
    sendSuccess(res, result);
  } catch (err) {
    if (err?.message === 'ESTIMATE_INVALID') {
      return res.status(400).json({ success: false, error: 'ESTIMATE_INVALID', message: 'The estimate needs a key and a total.' });
    }
    next(err);
  }
};

module.exports = {
  getEstimateHistory,
  getEstimateHistoryItem,
  recordEstimate,
  getScanHistory,
  getScanHistoryItem,
  getWishlistHistory,
  getWishlistHistoryItem,
  getCheckoutHistory,
  getCheckoutHistoryItem,
};
