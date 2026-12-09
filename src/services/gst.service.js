const axios = require('axios');
const config = require('../config/env');

// GSTIN verification through gstin.cloud (Dec 2026; replaced Sandbox).
// GET https://gstin.cloud/api/v1/verify/{GSTIN} with header X-API-Key.
// 1 credit per live lookup; a not-found (404) or malformed (422) GSTIN and
// any failed call are not charged, and a GSTIN re-checked within 60 s is free.

const GSTIN_CLOUD_BASE_URL = 'https://gstin.cloud/api/v1';
/** The GSTIN check runs while the person waits on sign-up or Profile. */
const GST_TIMEOUT_MS = 15_000;

const GSTIN_PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const GSTIN_CHARSET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/**
 * The 15th character of a GSTIN is a check character over the first 14
 * (mod-36, alternating weights 1 and 2). A typo fails it, so the number is
 * refused here without spending a lookup.
 */
const hasValidCheckChar = (gstin) => {
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const product = GSTIN_CHARSET.indexOf(gstin[i]) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return GSTIN_CHARSET[(36 - (sum % 36)) % 36] === gstin[14];
};

const isWellFormedGstin = (gstin) => GSTIN_PATTERN.test(gstin) && hasValidCheckChar(gstin);

// GST_VERIFY_MODE=mock (dev only): accept any structurally valid GSTIN and
// return stub details so registration can be exercised without an API key.
const mockVerifyGST = (gstNumber) => {
  const gstin = gstNumber.toUpperCase();
  if (!GSTIN_PATTERN.test(gstin)) {
    throw new Error('INVALID_GST_NUMBER');
  }

  console.warn(`[GST Service] GST_VERIFY_MODE=mock — returning stub data for ${gstin} (no real GSTN lookup).`);
  return {
    // Marked so callers never persist stub details over real GSTN data.
    isMock: true,
    gstNumber: gstin,
    legalName: 'Dev Mode Business',
    tradeName: 'Dev Mode Business',
    businessType: 'Regular',
    companyType: 'Regular',
    address: 'Dev Mode Address, India',
    stateCode: gstin.substring(0, 2),
    stateName: '',
    pincode: '',
    gstStatus: 'Active'
  };
};

/** gstin.cloud's `data` object in the shape the rest of the server reads. */
const mapGstinCloud = (data, gstin, isSampleData) => {
  const legalName = data.legal_name || data.trade_name || '';
  const tradeName = data.trade_name || data.legal_name || '';
  const companyType = data.constitution || data.taxpayer_type || 'Regular';
  return {
    // A gstin.cloud sandbox key answers with sample data: treat it like the
    // dev stub so it is never saved over a shop's real details.
    ...(isSampleData ? { isMock: true } : {}),
    gstNumber: data.gstin || gstin,
    legalName,
    tradeName,
    businessType: companyType, // Kept for backward compatibility
    companyType,
    address: data.address || 'N/A',
    stateCode: data.state_code || gstin.substring(0, 2),
    stateName: data.state || '',
    pincode: data.pincode || '',
    gstStatus: data.status || 'Active'
  };
};

const verifyGST = async (gstNumber, deps = { axios }) => {
  if (!gstNumber || gstNumber.length < 15) {
    throw new Error('INVALID_GST_NUMBER');
  }

  if (config.gstVerifyMode === 'mock') {
    return mockVerifyGST(gstNumber);
  }

  const gstin = String(gstNumber).trim().toUpperCase();
  if (!isWellFormedGstin(gstin)) {
    throw new Error('INVALID_GST_NUMBER');
  }

  const apiKey = config.gstinCloud.apiKey;
  if (!apiKey) {
    console.error('[GST Service] GSTIN_CLOUD_API_KEY is not set — cannot verify GSTINs.');
    throw new Error('GST_VERIFICATION_FAILED');
  }

  let response;
  try {
    response = await deps.axios.get(`${GSTIN_CLOUD_BASE_URL}/verify/${encodeURIComponent(gstin)}`, {
      headers: { 'X-API-Key': apiKey, Accept: 'application/json' },
      timeout: GST_TIMEOUT_MS,
    });
  } catch (error) {
    const status = error.response?.status;
    console.error('[GST Service] Failed to verify GST:', status || '', error.response?.data || error.message);
    // 404 = not in GST records, 422 = wrong format / check character,
    // 400 = bad request. Everything else (401 key, 402 credits, 429 rate,
    // 5xx, timeout) is our side, not the shop's number.
    if (status === 404 || status === 422 || status === 400) throw new Error('INVALID_GST_NUMBER');
    throw new Error('GST_VERIFICATION_FAILED');
  }

  const body = response.data || {};
  if (body.success !== true || !body.data || !body.data.gstin) {
    console.error('[GST Service] Unexpected verify response:', body.error || body);
    throw new Error('INVALID_GST_NUMBER');
  }

  return mapGstinCloud(body.data, gstin, body.sandbox === true);
};

module.exports = {
  verifyGST,
  isWellFormedGstin,
};
