const mongoose = require('mongoose');
const EstimateHistory = require('../models/estimateHistory.model');
const { ownWorkFilter } = require('./userScope.service');
const { pageQuery, readPage } = require('./historyPage');

/**
 * Settings -> History -> Estimates: every Estimated Invoice the shop sent
 * out, newest first (owner, 5 Dec 2026).
 */

const MAX_TEXT = 200;
const MAX_PIECES = 100;
const BREAKDOWN_KEYS = [
  'gold', 'diamond', 'colorstone', 'labour', 'wastage', 'otherCharges', 'subTotal', 'tax', 'discount', 'total',
];

const shortText = (value) =>
  (typeof value === 'string' || typeof value === 'number' ? String(value).trim().slice(0, MAX_TEXT) : '');

const wholeRupees = (value) => {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.round(number) : 0;
};

/** The card's figures as numbers, nothing else; null when there are none. */
function cleanBreakdown(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const key of BREAKDOWN_KEYS) out[key] = wholeRupees(raw[key]);
  return out;
}

/** A cart's pieces, each its name, code and MRP; null when not a cart. */
function cleanPieces(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  return raw.slice(0, MAX_PIECES).map((piece) => ({
    itemName: shortText(piece?.itemName ?? piece?.name),
    tagCode: shortText(piece?.tagCode ?? piece?.code),
    mrp: wholeRupees(piece?.mrp ?? piece?.total),
  }));
}

/**
 * Records an estimate the session just sent. The same key again (the same
 * estimate sent a second way) writes nothing more. Returns
 * { recorded, id } — recorded false for a repeat. Throws
 * ESTIMATE_INVALID for a body with no key or no total.
 */
async function recordEstimate(user, body = {}) {
  const businessId = String(user?.businessId || '');
  const userId = String(user?.userId || '').trim();
  const estimateKey = shortText(body.estimateKey);
  const total = wholeRupees(body.total);
  if (!mongoose.isValidObjectId(businessId) || !userId || !estimateKey || total <= 0) {
    const error = new Error('ESTIMATE_INVALID');
    error.statusCode = 400;
    throw error;
  }
  const pieces = cleanPieces(body.pieces);
  const key = { businessId, userId, estimateKey };
  try {
    const result = await EstimateHistory.updateOne(
      key,
      {
        $setOnInsert: {
          scanId: shortText(body.scanId),
          itemName: shortText(body.itemName),
          tagCode: shortText(body.tagCode),
          pieceCount: pieces ? pieces.length : 1,
          total,
          breakdown: cleanBreakdown(body.breakdown),
          pieces,
        },
      },
      { upsert: true },
    );
    const line = await EstimateHistory.findOne(key).select('_id').lean();
    return { recorded: result.upsertedCount > 0, id: line ? String(line._id) : null };
  } catch (error) {
    if (error?.code === 11000) return { recorded: false, id: null };
    throw error;
  }
}

const visibleFilter = (user) => ({ businessId: user.businessId, ...ownWorkFilter(user) });

function estimateQuery(user, { limit, before } = {}) {
  return pageQuery(EstimateHistory, visibleFilter(user), { limit, before })
    .select('scanId itemName tagCode pieceCount total createdAt');
}

/** A page: { items: [{ id, scanId, itemName, tagCode, pieceCount, total, createdAt }], nextCursor }. */
async function listEstimates(user, { limit, before } = {}) {
  const { lines, nextCursor } = await readPage(estimateQuery(user, { limit, before }), { limit });
  return {
    items: lines.map((line) => ({
      id: String(line._id),
      scanId: line.scanId || '',
      itemName: line.itemName,
      tagCode: line.tagCode,
      pieceCount: line.pieceCount,
      total: line.total,
      createdAt: line.createdAt,
    })),
    nextCursor,
  };
}

/** One estimate whole; null when the session may not see it (or there is none). */
async function getEstimate(user, id) {
  if (!mongoose.isValidObjectId(String(id || ''))) return null;
  const line = await EstimateHistory.findOne({ _id: id, ...visibleFilter(user) }).lean();
  if (!line) return null;
  return {
    id: String(line._id),
    scanId: line.scanId || '',
    itemName: line.itemName,
    tagCode: line.tagCode,
    pieceCount: line.pieceCount,
    total: line.total,
    breakdown: line.breakdown ?? null,
    pieces: line.pieces ?? null,
    createdAt: line.createdAt,
  };
}

module.exports = { recordEstimate, estimateQuery, listEstimates, getEstimate, cleanBreakdown, cleanPieces };
