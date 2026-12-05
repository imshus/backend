const mongoose = require('mongoose');

// Kept for six months, as the other History lists are, then dropped by
// MongoDB itself (the TTL index below).
const ESTIMATE_HISTORY_TTL_SECONDS = 180 * 24 * 60 * 60;

/**
 * One Estimated Invoice the shop sent out — shared on WhatsApp, saved to
 * Drive, downloaded, emailed or printed — for Settings -> History ->
 * Estimates (owner, 5 Dec 2026). Written by POST /history/estimates; the
 * same estimate sent again (same piece, same figures) is one line.
 */
const estimateHistorySchema = new mongoose.Schema(
  {
    businessId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Business',
      required: true,
    },
    // The account that sent it: the owner's business_users id, or the
    // Employee document's.
    userId: {
      type: String,
      required: true,
    },
    // What makes two sends one estimate: the app's key (the scan, or the
    // cart's pieces, with the total).
    estimateKey: {
      type: String,
      required: true,
    },
    // The scan it was priced from, when it was one scan; '' for a cart.
    scanId: { type: String, default: '' },
    itemName: { type: String, default: '', trim: true },
    tagCode: { type: String, default: '', trim: true },
    // Number of pieces: 1 for a scan, the cart's count otherwise.
    pieceCount: { type: Number, default: 1 },
    // The Grand Total the estimate ended on, in whole rupees.
    total: { type: Number, default: 0 },
    // The figures as the card showed them (gold, diamond, colorstone,
    // labour, wastage, otherCharges, subTotal, tax, discount, total) and,
    // for a cart, its pieces.
    breakdown: { type: mongoose.Schema.Types.Mixed, default: null },
    pieces: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  {
    timestamps: true,
    collection: 'estimate_history',
  },
);

estimateHistorySchema.index({ businessId: 1, userId: 1, estimateKey: 1 }, { unique: true });
// Lists, newest first: an employee's own, and the shop's.
estimateHistorySchema.index({ businessId: 1, userId: 1, createdAt: -1, _id: -1 });
estimateHistorySchema.index({ businessId: 1, createdAt: -1, _id: -1 });
estimateHistorySchema.index({ createdAt: 1 }, { expireAfterSeconds: ESTIMATE_HISTORY_TTL_SECONDS });

module.exports = mongoose.model('EstimateHistory', estimateHistorySchema);
