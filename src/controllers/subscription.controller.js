const { sendSuccess } = require('../utils/apiResponse');
const licenseService = require('../services/license.service');
const walletService = require('../services/wallet.service');
const creditService = require('../services/credit.service');
const ScanBilling = require('../models/scanBilling.model');
const CreditTransaction = require('../models/creditTransaction.model');
const billingConfigService = require('../services/billingConfig.service');
const paymentService = require('../services/payment.service');
const referralService = require('../services/referral.service');
const Business = require('../models/business.model');
const Employee = require('../models/employee.model');
const mongoose = require('mongoose');

/**
 * The licence and the wallet as every subscription read sees them, so the
 * owner's Subscription screen and an employee's Settings tile can never tell
 * the same shop two different things. In this order: reading the licence is
 * what ends a lapsed trial and empties its credits, so the wallet is read
 * after it.
 */
async function readSubscriptionState(businessId) {
  const licence = await licenseService.getLicenseOverview(businessId);
  const wallet = await walletService.ensureWallet(businessId);
  const creditBalance = licence.walletEnabled ? Number(wallet.creditBalance || 0) : 0;
  return { ...licence, wallet, creditBalance };
}

/** Where the shop's trial stands, read off the licence the way the app reads it. */
function trialStatusOf(license) {
  if (license.licenseStatus === 'FREE_TRIAL_LICENSE') return 'ACTIVE';
  if (license.trialExpiredAt) return 'EXPIRED';
  return 'NOT_STARTED';
}

/**
 * An employee's token lives fifteen minutes; one removed from the shop in
 * that time is refused here, as every permission-guarded route refuses them.
 */
async function assertActiveEmployeeOf(businessId, employeeId) {
  const employee = mongoose.isValidObjectId(employeeId)
    ? await Employee.findById(employeeId).select('isActive businessId').lean()
    : null;
  if (!employee || employee.isActive === false || String(employee.businessId) !== String(businessId)) {
    const error = new Error('UNAUTHORIZED');
    error.statusCode = 401;
    throw error;
  }
}

/** Earn & Invite: this person's own code and how their referrals are doing. */
async function getReferralOverview(req, res, next) {
  try {
    const overview = await referralService.getReferralOverview({
      businessId: req.user.businessId,
      userId: req.user.userId,
    });
    sendSuccess(res, overview);
  } catch (error) {
    next(error);
  }
}

async function getOverview(req, res, next) {
  try {
    const businessId = req.user.businessId;
    // Four reads that need nothing from each other, side by side: Home asks
    // for this on every visit and every minute it stays open.
    const [state, cfg, monthSummary, business] = await Promise.all([
      readSubscriptionState(businessId),
      billingConfigService.getEffectiveConfig(),
      paymentService.getMonthCostSummary({ businessId }),
      // Offered again in the email popup before the next payment.
      Business.findById(businessId).select('billingEmail').lean(),
    ]);
    const {
      license,
      licenseStatus,
      walletEnabled,
      scannerEnabled,
      rechargeEnabled,
      paymentHistoryEnabled,
      trialDaysRemaining,
      trialHoursRemaining,
      wallet,
      creditBalance,
    } = state;

    let creditWarningLevel = 'NONE';
    // The balance a new scan needs to be above; the app's Scan popup uses the
    // same figure, so the screen and the server refuse at the same point.
    const minScanBalance = billingConfigService.minScanBalanceOf(cfg);

    if (walletEnabled && creditBalance <= minScanBalance) {
      creditWarningLevel = 'BLOCKED';
    } else if (walletEnabled && creditBalance <= Number(cfg.criticalCreditThreshold || 10)) {
      creditWarningLevel = 'CRITICAL';
    } else if (walletEnabled && creditBalance <= Number(cfg.lowCreditThreshold || 20)) {
      creditWarningLevel = 'LOW';
    }

    sendSuccess(res, {
      licenseStatus,
      status: licenseStatus,
      walletEnabled,
      scannerEnabled,
      rechargeEnabled,
      paymentHistoryEnabled,
      // A trial that has not started has no length of its own yet: what it
      // will get is the configured one. The licence document's figure was
      // written when the document was, so an account created under the old
      // ten-day default still carried 10 here and the app said "10 days
      // free" against a seven-day rule. Once started, the document's figure
      // is what was actually granted and stands.
      trialDays: license.licenseStatus === 'NO_LICENSE'
        ? Number(cfg.trialDays || 15)
        : license.trialDays,
      trialCredits: license.trialCredits,
      trialStartDate: license.trialStartDate,
      trialEndDate: license.trialEndDate,
      trialExpiredAt: license.trialExpiredAt,
      trialDaysRemaining,
      trialHoursRemaining,
      purchaseAmount: license.purchaseAmount,
      purchaseDate: license.purchaseDate,
      permanentActivatedAt: license.permanentActivatedAt,
      purchaseOrderId: license.purchaseOrderId,
      purchasePaymentId: license.purchasePaymentId,
      purchaseInvoiceNumber: license.purchaseInvoiceNumber,
      applicationPurchased: license.licenseStatus === 'PERMANENT_LICENSE',
      bonusCredits: Number(cfg.purchasedBonusCredits || 1000),
      creditBalance: walletEnabled ? creditBalance : 0,
      lowCreditThreshold: Number(cfg.lowCreditThreshold || 20),
      criticalCreditThreshold: Number(cfg.criticalCreditThreshold || 10),
      minScanBalance,
      creditWarningLevel,
      todayScans: walletEnabled ? monthSummary.todayScans : 0,
      monthScans: walletEnabled ? monthSummary.monthScans : 0,
      todayScanCost: walletEnabled ? monthSummary.todayScanCost : 0,
      currentMonthCost: walletEnabled ? monthSummary.currentMonthCost : 0,
      applicationPrice: Number(cfg.applicationPrice || 15000),
      freeTrialCreditsConfigured: Number(cfg.freeTrialCredits || 100),
      purchasedBonusCreditsConfigured: Number(cfg.purchasedBonusCredits || 1000),
      trialDaysConfigured: Number(cfg.trialDays || 15),
      lastScanCost: walletEnabled ? (wallet.lastScanCost || 0) : 0,
      lastScanAt: walletEnabled ? wallet.lastScanAt : null,
      billingEmail: business?.billingEmail || '',
    });
  } catch (error) {
    next(error);
  }
}

/**
 * What anyone signed in to the shop may see of its subscription: the plan,
 * the trial and the credits, read exactly as the overview reads them. An
 * employee's Settings screen shows this; the overview itself, with prices,
 * order ids and invoice numbers, stays the owner's.
 */
async function getSummary(req, res, next) {
  try {
    const { businessId, userId } = req.user;
    if (String(req.user.role || '').trim().toUpperCase() === 'EMP') {
      await assertActiveEmployeeOf(businessId, userId);
    }

    const { license, trialDaysRemaining, creditBalance } = await readSubscriptionState(businessId);

    sendSuccess(res, {
      status: license.licenseStatus,
      trialStatus: trialStatusOf(license),
      trialDaysRemaining,
      trialEndDate: license.trialEndDate,
      applicationPurchased: license.licenseStatus === 'PERMANENT_LICENSE',
      permanentActivatedAt: license.permanentActivatedAt,
      creditBalance,
    });
  } catch (error) {
    next(error);
  }
}

async function startTrial(req, res, next) {
  try {
    const businessId = req.user.businessId;
    const actorUserId = req.user.userId;

    // The same start a new registration gets, for the accounts from before
    // trials began on their own.
    const result = await licenseService.startTrialWithCredits(businessId, actorUserId);

    const wallet = await walletService.ensureWallet(businessId);

    sendSuccess(res, {
      trialStarted: result.started,
      reason: result.reason || null,
      licenseStatus: result.license.licenseStatus,
      trialStartDate: result.license.trialStartDate,
      trialEndDate: result.license.trialEndDate,
      creditBalance: wallet.creditBalance,
    });
  } catch (error) {
    next(error);
  }
}

async function purchaseApplication(req, res, next) {
  const error = new Error('PURCHASE_VIA_PAYMENT_REQUIRED');
  error.statusCode = 400;
  next(error);
}

function resolveTargetBusinessId(req) {
  const requestedBusinessId = req.body?.businessId;
  if (requestedBusinessId) {
    return requestedBusinessId;
  }
  return req.user.businessId;
}

async function addCredits(req, res, next) {
  try {
    const businessId = resolveTargetBusinessId(req);
    const amount = Number(req.body?.amount || 0);
    const note = String(req.body?.note || 'Admin credit add');

    const wallet = await creditService.addCreditsByAdmin({
      businessId,
      actionByUserId: req.user.userId,
      amount,
      note,
    });

    sendSuccess(res, { creditBalance: wallet.creditBalance });
  } catch (error) {
    next(error);
  }
}

async function removeCredits(req, res, next) {
  try {
    const businessId = resolveTargetBusinessId(req);
    const amount = Number(req.body?.amount || 0);
    const note = String(req.body?.note || 'Admin credit remove');

    const wallet = await creditService.removeCreditsByAdmin({
      businessId,
      actionByUserId: req.user.userId,
      amount,
      note,
    });

    sendSuccess(res, { creditBalance: wallet.creditBalance });
  } catch (error) {
    next(error);
  }
}

async function setCredits(req, res, next) {
  try {
    const businessId = resolveTargetBusinessId(req);
    const targetAmount = Number(req.body?.amount || 0);
    const note = String(req.body?.note || 'Admin credit set');

    const wallet = await creditService.setCreditsByAdmin({
      businessId,
      actionByUserId: req.user.userId,
      targetAmount,
      note,
    });

    sendSuccess(res, { creditBalance: wallet.creditBalance });
  } catch (error) {
    next(error);
  }
}

async function resetCredits(req, res, next) {
  try {
    const businessId = resolveTargetBusinessId(req);
    const note = String(req.body?.note || 'Admin credit reset');

    const wallet = await creditService.resetCreditsByAdmin({
      businessId,
      actionByUserId: req.user.userId,
      note,
    });

    sendSuccess(res, { creditBalance: wallet.creditBalance });
  } catch (error) {
    next(error);
  }
}

async function getScanBillingHistory(req, res, next) {
  try {
    const businessId = req.user.businessId;
    const limit = Math.min(100, Math.max(1, Number(req.query?.limit || 20)));

    const rows = await ScanBilling.find({
      businessId,
      billingStatus: { $nin: ['PENDING', 'FAILED', 'RECONCILIATION_REQUIRED'] },
    })
      .sort({ billedAt: -1, createdAt: -1 })
      .limit(limit)
      .lean();

    // The tokens a scan burned and what they cost, beside what it was charged:
    // charge = costInr x marginMultiplier + the flat lines.
    const safeRows = rows.map((row) => ({
      scanId: row.scanId,
      model: String(row.model || ''),
      promptTokens: Number(row.promptTokens || 0),
      completionTokens: Number(row.completionTokens || 0),
      totalTokens: Number(row.promptTokens || 0) + Number(row.completionTokens || 0),
      costUsd: Number(row.totalUsd || 0),
      costInr: Number(row.costInr || 0),
      marginMultiplier: Number(row.marginMultiplier || 0),
      totalScanCharge: Number(row.totalScanCharge || 0),
      balanceBefore: Number(row.balanceBefore || 0),
      balanceAfter: Number(row.balanceAfter || 0),
      billedAt: row.billedAt || row.createdAt,
    }));

    sendSuccess(res, safeRows);
  } catch (error) {
    next(error);
  }
}

async function getCreditTransactionHistory(req, res, next) {
  try {
    const businessId = req.user.businessId;
    const page = Math.max(1, Number(req.query?.page || 1));
    const limit = Math.min(100, Math.max(1, Number(req.query?.limit || 20)));
    const skip = (page - 1) * limit;

    const [rows, totalRecords] = await Promise.all([
      CreditTransaction.find({ businessId })
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      CreditTransaction.countDocuments({ businessId }),
    ]);

    const totalPages = Math.max(1, Math.ceil(totalRecords / limit));

    // The ledger line, not the document: metadata is free-form and has
    // carried another shop's gateway ids before.
    const records = rows.map((row) => ({
      _id: row._id,
      type: row.type,
      amount: Number(row.amount || 0),
      balanceBefore: Number(row.balanceBefore || 0),
      balanceAfter: Number(row.balanceAfter || 0),
      note: row.note || '',
      createdAt: row.createdAt,
    }));

    sendSuccess(res, {
      records,
      page,
      limit,
      totalRecords,
      totalPages,
      hasNextPage: page < totalPages,
      hasPrevPage: page > 1,
    });
  } catch (error) {
    next(error);
  }
}

module.exports = {
  getOverview,
  getSummary,
  getReferralOverview,
  startTrial,
  purchaseApplication,
  addCredits,
  removeCredits,
  setCredits,
  resetCredits,
  getScanBillingHistory,
  getCreditTransactionHistory,
};
