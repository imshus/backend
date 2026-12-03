const ScanBilling = require('../models/scanBilling.model');
const ScanHistory = require('../models/scanHistory.model');

/** How many scans the log lists; older ones are counted but not listed. */
const ENTRY_LIMIT = 100;

/** India is UTC+5:30, and the shop's month is its own, not the server's. */
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

/** Midnight on the first of the current month in India, as an instant. */
function startOfMonthIST(now = new Date()) {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const firstIST = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1, 0, 0, 0, 0);
  return new Date(firstIST - IST_OFFSET_MS);
}

const round2 = (amount) => Math.round((Number(amount) || 0) * 100) / 100;

/**
 * What one employee's scanning has cost: how many scans they ran, what came
 * off the wallet for them, and the last hundred of those scans with the tag
 * each one read.
 *
 * Counted from the billing records, not from scan history: history is kept
 * for a while and then dropped (its TTL index), while a billing row is what
 * the wallet was actually charged on and stays. The tag's name and code come
 * from history where it is still there, so an older scan is listed by its
 * figures alone rather than left out.
 *
 * A scan that cost nothing (no token usage came back) is a scan the employee
 * ran, so it counts; it just adds nothing to the charge.
 */
async function creditsUsedBy({ businessId, userId }) {
  const monthStart = startOfMonthIST();
  const match = { businessId, userId, billingStatus: 'SUCCEEDED' };

  const [totals, rows] = await Promise.all([
    ScanBilling.aggregate([
      { $match: match },
      {
        $group: {
          _id: null,
          totalScans: { $sum: 1 },
          totalCharge: { $sum: '$totalScanCharge' },
          lastUsedAt: { $max: '$billedAt' },
          monthScans: { $sum: { $cond: [{ $gte: ['$billedAt', monthStart] }, 1, 0] } },
          monthCharge: {
            $sum: { $cond: [{ $gte: ['$billedAt', monthStart] }, '$totalScanCharge', 0] },
          },
        },
      },
    ]),
    ScanBilling.find(match)
      .sort({ billedAt: -1, _id: -1 })
      .limit(ENTRY_LIMIT)
      .select('scanId totalScanCharge billedAt')
      .lean(),
  ]);

  const scanIds = rows.map((row) => row.scanId);
  const scans = scanIds.length
    ? await ScanHistory.find({ businessId, scanId: { $in: scanIds } })
        .select('scanId itemName tagCode')
        .lean()
    : [];
  const byScanId = new Map(scans.map((scan) => [String(scan.scanId), scan]));

  const summary = totals[0] || {};
  return {
    totalScans: summary.totalScans || 0,
    totalCharge: round2(summary.totalCharge),
    monthScans: summary.monthScans || 0,
    monthCharge: round2(summary.monthCharge),
    lastUsedAt: summary.lastUsedAt ? new Date(summary.lastUsedAt).toISOString() : null,
    entries: rows.map((row) => {
      const scan = byScanId.get(String(row.scanId));
      return {
        scanId: row.scanId,
        itemName: scan?.itemName || '',
        tagCode: scan?.tagCode || '',
        charge: round2(row.totalScanCharge),
        at: row.billedAt ? new Date(row.billedAt).toISOString() : null,
      };
    }),
    // So the app can say "showing the last 100 of 128".
    entryLimit: ENTRY_LIMIT,
  };
}

module.exports = { creditsUsedBy, startOfMonthIST };
