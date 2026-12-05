/**
 * Settings -> History -> Estimates (services/estimateHistory.service.js): the
 * body the app sends is cleaned to whole-rupee figures and short texts, a
 * body with no key or total is refused, and a list line is what the app
 * needs to show it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const EstimateHistory = require('../src/models/estimateHistory.model');
const estimates = require('../src/services/estimateHistory.service');

const user = { businessId: '507f1f77bcf86cd799439011', userId: 'u1', role: 'OWNER' };

test('the figures are whole rupees, only the card\'s keys, never negative', () => {
  const clean = estimates.cleanBreakdown({ gold: 100000.4, diamond: '50000', labour: -5, tax: 4800.6, total: 164800, extra: 9 });
  assert.equal(clean.gold, 100000);
  assert.equal(clean.diamond, 50000);
  assert.equal(clean.labour, 0);
  assert.equal(clean.tax, 4801);
  assert.equal(clean.total, 164800);
  assert.equal('extra' in clean, false);
  assert.equal(estimates.cleanBreakdown(null), null);
});

test('a cart\'s pieces keep name, code and MRP; no pieces is not a cart', () => {
  assert.deepEqual(estimates.cleanPieces([{ name: 'Ring', code: 'R1', total: 25000.2 }]), [
    { itemName: 'Ring', tagCode: 'R1', mrp: 25000 },
  ]);
  assert.equal(estimates.cleanPieces([]), null);
  assert.equal(estimates.cleanPieces(undefined), null);
});

test('an estimate with no key or no total is refused before anything is written', async () => {
  const original = EstimateHistory.updateOne;
  let writes = 0;
  EstimateHistory.updateOne = async () => { writes += 1; return { upsertedCount: 1 }; };
  try {
    await assert.rejects(estimates.recordEstimate(user, { total: 500 }), { message: 'ESTIMATE_INVALID' });
    await assert.rejects(estimates.recordEstimate(user, { estimateKey: 'scan-1:0', total: 0 }), { message: 'ESTIMATE_INVALID' });
    assert.equal(writes, 0);
  } finally {
    EstimateHistory.updateOne = original;
  }
});

test('a new estimate is written once with its cleaned figures; a repeat is not new', async () => {
  const originals = { updateOne: EstimateHistory.updateOne, findOne: EstimateHistory.findOne };
  const seen = new Map();
  let lastSet = null;
  EstimateHistory.updateOne = async (key, update) => {
    const id = `${key.userId}:${key.estimateKey}`;
    if (seen.has(id)) return { upsertedCount: 0 };
    seen.set(id, true);
    lastSet = update.$setOnInsert;
    return { upsertedCount: 1 };
  };
  EstimateHistory.findOne = () => ({ select: () => ({ lean: async () => ({ _id: 'abc123' }) }) });
  try {
    const body = { estimateKey: 'scan-1:164800', total: 164800, scanId: 'scan-1', itemName: '20K Gold Earrings', tagCode: 'ER-1', breakdown: { gold: 100000, total: 164800 } };
    const first = await estimates.recordEstimate(user, body);
    const again = await estimates.recordEstimate(user, body);
    assert.equal(first.recorded, true);
    assert.equal(again.recorded, false);
    assert.equal(lastSet.itemName, '20K Gold Earrings');
    assert.equal(lastSet.pieceCount, 1);
    assert.equal(lastSet.breakdown.gold, 100000);
  } finally {
    Object.assign(EstimateHistory, originals);
  }
});
