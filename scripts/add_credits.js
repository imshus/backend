#!/usr/bin/env node
/**
 * Adds credits to one shop's wallet, by the number its owner signs in with —
 * what support is given to search on.
 *
 *   node scripts/add_credits.js --phone 8084286876 --amount 1000           # dry run: shows the wallet, writes nothing
 *   node scripts/add_credits.js --phone 8084286876 --amount 1000 --apply   # adds them
 *   node scripts/add_credits.js --phone 8084286876 --amount 1000 --apply --note "Goodwill"
 *
 * grant_license.js already grants the purchase bonus when it puts a shop on
 * a permanent licence, and leaves a shop that is already permanent alone —
 * credits included. This is for that shop: one already licensed, which the
 * owner wants topped up anyway.
 *
 * Goes through creditService.addCreditsByAdmin, so the wallet balance and a
 * CREDIT_ADD transaction are written the same way the admin screen writes
 * them, and the row says who asked and why.
 */
require('dotenv').config();
const mongoose = require('mongoose');

const config = require('../src/config/env');
const BusinessUser = require('../src/models/businessUser.model');
const Business = require('../src/models/business.model');
const OrganizationLicense = require('../src/models/organizationLicense.model');
const OrganizationWallet = require('../src/models/organizationWallet.model');
const creditService = require('../src/services/credit.service');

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

/** The shop behind a sign-in number, read without writing anything. */
async function findShop(phone) {
  const normalized = tenDigits(phone);
  if (normalized.length !== 10) {
    throw new Error('--phone must be the 10-digit number the owner signs in with');
  }

  const license = await OrganizationLicense.findOne({ ownerPhone: normalized }).lean();
  let businessId = license?.businessId ?? null;

  if (!businessId) {
    const owner = await BusinessUser.findOne({ phone: normalized, role: { $ne: 'EMP' } })
      .sort({ createdAt: 1 })
      .lean();
    businessId = owner?.businessId ?? null;
  }
  if (!businessId) throw new Error(`No shop signs in with ${normalized}`);

  const business = await Business.findById(businessId).lean();
  const wallet = await OrganizationWallet.findOne({ businessId }).lean();
  return { phone: normalized, businessId, business, license, wallet };
}

async function main() {
  const args = parseArgs(process.argv);
  const amount = Number(args.amount);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('--amount must be a positive number of credits');
  }

  await mongoose.connect(config.mongodb.uri);
  try {
    const shop = await findShop(args.phone);
    const balance = Number(shop.wallet?.creditBalance) || 0;

    console.log('shop       ', shop.business?.tradeName || shop.business?.legalName || '(unnamed)');
    console.log('businessId ', String(shop.businessId));
    console.log('licence    ', shop.license?.licenseStatus || '(none)');
    console.log('balance    ', balance);
    console.log('adding     ', amount, '→', balance + amount);

    if (!args.apply) {
      console.log('\nDRY RUN (nothing is written; pass --apply to add them)');
      return;
    }

    const result = await creditService.addCreditsByAdmin({
      businessId: shop.businessId,
      actionByUserId: null,
      amount,
      note: typeof args.note === 'string' ? args.note : 'Credits added by the owner',
    });
    const after = Number(result?.creditBalance);
    console.log(`\nADDED: ${amount} credits to ${shop.phone}`);
    if (Number.isFinite(after)) console.log('balance    ', after);
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
