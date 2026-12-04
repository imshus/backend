#!/usr/bin/env node
/**
 * Puts one shop on a permanent licence ("pro"), by the number its owner
 * signs in with — what support is given to search on.
 *
 *   node scripts/grant_license.js --phone 8084286876            # dry run: shows the shop, writes nothing
 *   node scripts/grant_license.js --phone 8084286876 --apply    # activates the licence
 *   node scripts/grant_license.js --phone 8084286876 --apply --amount 12000
 *   node scripts/grant_license.js --phone 8084286876 --apply --no-bonus
 *   node scripts/grant_license.js --phone 8084286876 --apply --credits 1000
 *
 * Goes through licenseService.activatePermanentLicense, the path a Razorpay
 * purchase takes, so the record reads like a purchase (dated now; order and
 * payment ids empty, since there was no payment; amount 0 unless --amount is
 * given), the wallet is enabled, the referral reward fires, and a shop that is
 * already permanent is left alone. The purchase bonus credits a paying shop
 * gets (billing config's purchasedBonusCredits, 1000 unless changed) are
 * granted too (--credits sets another number), unless --no-bonus. No
 * licence-transaction row is written:
 * those belong to payments, and there was none.
 */
require('dotenv').config();
const mongoose = require('mongoose');

const config = require('../src/config/env');
const BusinessUser = require('../src/models/businessUser.model');
const Business = require('../src/models/business.model');
const OrganizationLicense = require('../src/models/organizationLicense.model');
const licenseService = require('../src/services/license.service');
const creditService = require('../src/services/credit.service');
const billingConfigService = require('../src/services/billingConfig.service');

function parseArgs(argv) {
  const args = {};
  for (let index = 2; index < argv.length; index += 1) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key.startsWith('--')) continue;
    args[key.slice(2)] = value && !value.startsWith('--') ? value : true;
    if (value && !value.startsWith('--')) index += 1;
  }
  return args;
}

const tenDigits = (phone) => String(phone || '').replace(/\D/g, '').slice(-10);

/**
 * The shop behind a sign-in number, read without writing anything.
 *
 * The ACCOUNT is the anchor, never the licence. phone is unique on
 * business_users, so a number names exactly one account and therefore exactly
 * one shop — the one that number actually signs in to.
 *
 * organization_licenses cannot be searched by ownerPhone for this: a shop that
 * registered, was removed and registered again leaves its old licence rows
 * behind, each still carrying the owner's number, and nothing marks which one
 * is live. Reading the licence first picked one of those dead rows and the
 * licence was granted to a business nobody can log in to — which is exactly
 * what happened to three shops on 4 Dec 2026. Any such leftovers are listed,
 * so support can see why a shop's number shows up several times.
 */
async function findShop(phone) {
  const normalized = tenDigits(phone);
  if (normalized.length !== 10) {
    throw new Error('--phone must be the 10-digit number the owner signs in with');
  }

  const account = await BusinessUser.findOne({ phone: normalized }).lean();
  if (!account) return null;
  if (String(account.role || '').toUpperCase() !== 'OWNER') {
    throw new Error(
      `${normalized} is an employee's number (role ${account.role}). A licence belongs to the shop, `
        + "so run this with the owner's sign-in number.",
    );
  }

  const businessId = account.businessId;
  const [business, license, otherRows] = await Promise.all([
    Business.findById(businessId).lean(),
    OrganizationLicense.findOne({ businessId }).lean(),
    OrganizationLicense.find({ ownerPhone: normalized, businessId: { $ne: businessId } })
      .select('businessId licenseStatus')
      .lean(),
  ]);

  return { phone: normalized, businessId, business, license, account, otherRows };
}

/**
 * @param {object} options
 * @param {string} options.phone     The owner's sign-in number.
 * @param {boolean} options.apply    Write. Without it nothing is saved.
 * @param {number} [options.amount]  Recorded as the purchase amount (default 0).
 * @param {boolean} [options.bonus]  Grant the purchase bonus credits too (default true).
 * @param {number} [options.credits] How many bonus credits (default: the billing config's).
 */
async function grantLicense({ phone, apply = false, amount = 0, bonus = true, credits = null }) {
  const shop = await findShop(phone);
  if (!shop) {
    throw new Error(`No owner account signs in with ${tenDigits(phone)}`);
  }

  const status = shop.license?.licenseStatus || 'NO_LICENSE (no licence record yet)';
  console.log(`shop        ${shop.business?.tradeName || shop.business?.legalName || '(no name)'}`);
  console.log(`gstin       ${shop.business?.gstNumber || '(none)'}`);
  console.log(`businessId  ${shop.businessId}`);
  console.log(`account     ${shop.account._id}  (last signed in ${shop.account.lastLoginAt ? new Date(shop.account.lastLoginAt).toISOString() : 'never'})`);
  console.log(`licence     ${status}`);
  if (shop.license?.trialEndDate) {
    console.log(`trial ends  ${new Date(shop.license.trialEndDate).toISOString()}`);
  }

  // Said out loud so nobody goes looking for the licence on one of these and
  // concludes the grant did not work.
  if (shop.otherRows?.length) {
    console.log(
      `\n${shop.otherRows.length} leftover licence row(s) carry this number from registrations that are gone.`,
    );
    console.log('They belong to no account and are not touched:');
    for (const row of shop.otherRows) {
      console.log(`  businessId ${row.businessId}  ${row.licenseStatus}`);
    }
    console.log('');
  }

  if (shop.license?.licenseStatus === 'PERMANENT_LICENSE') {
    console.log('already on a permanent licence; nothing to do');
    return { activated: false, reason: 'LICENSE_ALREADY_PERMANENT', businessId: shop.businessId };
  }

  if (!apply) {
    console.log('\nDRY RUN (nothing is written; pass --apply to activate)');
    return { activated: false, reason: 'DRY_RUN', businessId: shop.businessId };
  }

  const result = await licenseService.activatePermanentLicense({
    businessId: shop.businessId,
    actorUserId: null,
    purchaseAmount: Number(amount || 0),
  });

  console.log(
    result.activated
      ? `\nACTIVATED: ${shop.phone} is on a permanent licence (amount recorded: ${Number(amount || 0)})`
      : `\nnot activated: ${result.reason}`,
  );

  // What a paying shop gets with its licence, granted the same way
  // payment.service does it on a verified purchase.
  if (result.activated && bonus) {
    const cfg = await billingConfigService.getEffectiveConfig();
    const bonusCredits = credits || Number(cfg.purchasedBonusCredits || 1000);
    await creditService.grantPurchaseBonusCredits({
      businessId: shop.businessId,
      actionByUserId: null,
      credits: bonusCredits,
      note: 'Application purchase bonus, licence granted by scripts/grant_license.js',
      metadata: { source: 'grant_license.js' },
    });
    console.log(`bonus       ${bonusCredits} credits granted`);
  }
  return { activated: result.activated, reason: result.reason || null, businessId: shop.businessId };
}

async function main() {
  const args = parseArgs(process.argv);
  if (!args.phone) {
    throw new Error('usage: node scripts/grant_license.js --phone <10 digits> [--apply] [--amount <rupees>] [--credits <n>]');
  }
  const credits = args.credits === undefined ? null : Number(args.credits);
  if (credits !== null && !(Number.isInteger(credits) && credits > 0)) {
    throw new Error('--credits must be a whole number above 0');
  }
  if (!config.mongodb?.uri) {
    throw new Error('MONGODB_URI is required');
  }

  await mongoose.connect(config.mongodb.uri.replace(/retryWrites=true/gi, 'retryWrites=false'));
  try {
    return await grantLicense({
      phone: String(args.phone),
      apply: Boolean(args.apply),
      amount: args.amount ? Number(args.amount) : 0,
      bonus: !(args['no-bonus'] || args.noBonus),
      credits,
    });
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main()
    .then((result) => process.exit(result.activated || result.reason === 'LICENSE_ALREADY_PERMANENT' || result.reason === 'DRY_RUN' ? 0 : 1))
    .catch((error) => {
      console.error(error.message || error);
      process.exit(1);
    });
}

module.exports = { grantLicense, findShop, parseArgs };
