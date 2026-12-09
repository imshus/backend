/**
 * GSTIN verification through gstin.cloud: response mapping, error mapping and
 * the local check-character test. The HTTP client is a fake — no real lookup.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/test';
process.env.JWT_ACCESS_SECRET = 'test-access-secret';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret';
process.env.MSG91_AUTH_KEY = 'test';
process.env.MSG91_TEMPLATE_ID = 'test';
process.env.OPENAI_API_KEY = 'test';
process.env.GST_VERIFY_MODE = 'live';
process.env.GSTIN_CLOUD_API_KEY = 'test-key';

const { verifyGST, isWellFormedGstin } = require('../src/services/gst.service');

// A real, registered GSTIN (the seller GSTIN in .env.example).
const GOOD = '07ABGCA3065M1ZG';

const fakeAxios = (handler) => {
  const calls = [];
  return {
    calls,
    get: async (url, options) => {
      calls.push({ url, options });
      return handler(url, options);
    },
  };
};
const httpError = (status, data = {}) => Object.assign(new Error(`HTTP ${status}`), { response: { status, data } });

test('check character: accepts a real GSTIN, refuses a one-character typo', () => {
  assert.equal(isWellFormedGstin(GOOD), true);
  assert.equal(isWellFormedGstin('07ABGCA3065M1ZH'), false);
  assert.equal(isWellFormedGstin('07ABGCA3065M1Z'), false);
});

test('maps a gstin.cloud response to the server shape and sends the key header', async () => {
  const http = fakeAxios(() => ({
    status: 200,
    data: {
      success: true,
      sandbox: false,
      data: {
        gstin: GOOD,
        legal_name: 'EXAMPLE JEWELLERS PRIVATE LIMITED',
        trade_name: 'Example Jewellers',
        status: 'Active',
        constitution: 'Private Limited Company',
        taxpayer_type: 'Regular',
        state: 'Delhi',
        state_code: '07',
        address: '12 Karol Bagh, New Delhi, 110005',
        pincode: '110005',
      },
    },
  }));

  const result = await verifyGST(GOOD.toLowerCase(), { axios: http });

  assert.equal(http.calls.length, 1);
  assert.equal(http.calls[0].url, `https://gstin.cloud/api/v1/verify/${GOOD}`);
  assert.equal(http.calls[0].options.headers['X-API-Key'], 'test-key');
  assert.deepEqual(result, {
    gstNumber: GOOD,
    legalName: 'EXAMPLE JEWELLERS PRIVATE LIMITED',
    tradeName: 'Example Jewellers',
    businessType: 'Private Limited Company',
    companyType: 'Private Limited Company',
    address: '12 Karol Bagh, New Delhi, 110005',
    stateCode: '07',
    stateName: 'Delhi',
    pincode: '110005',
    gstStatus: 'Active',
  });
});

test('a sample-data (sandbox key) answer is marked isMock so it is never saved', async () => {
  const http = fakeAxios(() => ({ data: { success: true, sandbox: true, data: { gstin: GOOD, legal_name: 'X' } } }));
  const result = await verifyGST(GOOD, { axios: http });
  assert.equal(result.isMock, true);
});

test('a bad check character is refused without a lookup', async () => {
  const http = fakeAxios(() => assert.fail('should not call the API'));
  await assert.rejects(verifyGST('07ABGCA3065M1ZH', { axios: http }), { message: 'INVALID_GST_NUMBER' });
  assert.equal(http.calls.length, 0);
});

test('404 / 422 mean the GSTIN is invalid; key, credit, rate and server errors are ours', async () => {
  for (const status of [404, 422, 400]) {
    const http = fakeAxios(() => { throw httpError(status); });
    await assert.rejects(verifyGST(GOOD, { axios: http }), { message: 'INVALID_GST_NUMBER' }, `status ${status}`);
  }
  for (const status of [401, 402, 429, 502, 503]) {
    const http = fakeAxios(() => { throw httpError(status); });
    await assert.rejects(verifyGST(GOOD, { axios: http }), { message: 'GST_VERIFICATION_FAILED' }, `status ${status}`);
  }
  const timeout = fakeAxios(() => { throw new Error('timeout of 15000ms exceeded'); });
  await assert.rejects(verifyGST(GOOD, { axios: timeout }), { message: 'GST_VERIFICATION_FAILED' });
});
