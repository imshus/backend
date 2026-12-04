/**
 * When an account was last seen, and on which kind of phone.
 *
 * What is pinned:
 *  - an authenticated request writes lastSeenAt and the platform the app
 *    named, onto business_users for a shop and employees for an employee
 *  - the same account is written at most once every few minutes, however
 *    many requests it makes
 *  - a client that names no platform, or names nonsense, leaves the last
 *    known one alone rather than wiping it
 *  - a request without a usable account writes nothing
 *  - a failed write never reaches the request it came with
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const Module = require('module');

const SERVICE = path.join(__dirname, '..', 'src', 'services', 'lastSeen.service.js');
const SERVICE_DIR = path.dirname(SERVICE);

const writes = { business: [], employee: [] };
let failNext = false;

const stub = (request, exports) => {
  const resolved = Module._resolveFilename(request, {
    id: SERVICE,
    filename: SERVICE,
    paths: Module._nodeModulePaths(SERVICE_DIR),
  });
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
};

const recorder = (into) => ({
  updateOne: (filter, update) => {
    if (failNext) {
      failNext = false;
      return Promise.reject(new Error('mongo is down'));
    }
    into.push({ filter, update });
    return Promise.resolve({ acknowledged: true });
  },
});

stub('../models/businessUser.model', recorder(writes.business));
stub('../models/employee.model', recorder(writes.employee));

const lastSeen = require(SERVICE);

const OWNER = '6b11433e16d2a1528e3d7144';
const EMPLOYEE = '6b11434216d2a1528e3d7147';

/** A request as the auth middleware hands it over. */
const request = (userId, role, platform) => ({
  user: { userId, role },
  headers: platform === undefined ? {} : { 'x-client-platform': platform },
});

/** updateOne is fired and not awaited, so let its promise settle. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

test.beforeEach(() => {
  writes.business.length = 0;
  writes.employee.length = 0;
  failNext = false;
});

test('a shop request writes when it was seen and the phone it came from', async () => {
  lastSeen.touch(request(OWNER, 'OWNER', 'android'));
  await settle();

  assert.equal(writes.business.length, 1);
  assert.equal(String(writes.business[0].filter._id), OWNER);
  assert.equal(writes.business[0].update.$set.lastPlatform, 'android');
  assert.ok(writes.business[0].update.$set.lastSeenAt instanceof Date);
  assert.equal(writes.employee.length, 0, 'a shop is not an employee');
});

test('an employee is written on their own record', async () => {
  lastSeen.touch(request(EMPLOYEE, 'EMP', 'ios'));
  await settle();

  assert.equal(writes.employee.length, 1);
  assert.equal(String(writes.employee[0].filter._id), EMPLOYEE);
  assert.equal(writes.employee[0].update.$set.lastPlatform, 'ios');
  assert.equal(writes.business.length, 0);
});

test('a counter making request after request is written once', async () => {
  const busy = '6b11433e16d2a1528e3d7001';
  for (let i = 0; i < 25; i += 1) lastSeen.touch(request(busy, 'OWNER', 'android'));
  await settle();

  assert.equal(writes.business.length, 1, 'one write, not twenty-five');
});

test('a client that names no platform leaves the known one alone', async () => {
  lastSeen.touch(request('6b11433e16d2a1528e3d7002', 'OWNER', undefined));
  lastSeen.touch(request('6b11433e16d2a1528e3d7003', 'OWNER', 'windows-phone'));
  lastSeen.touch(request('6b11433e16d2a1528e3d7004', 'OWNER', ''));
  await settle();

  assert.equal(writes.business.length, 3);
  for (const write of writes.business) {
    assert.ok(write.update.$set.lastSeenAt, 'the visit is still recorded');
    assert.equal('lastPlatform' in write.update.$set, false);
  }
});

test('the header is read case-insensitively and trimmed', () => {
  assert.equal(lastSeen.platformOf({ headers: { 'x-client-platform': ' IOS ' } }), 'ios');
  assert.equal(lastSeen.platformOf({ headers: {} }), '');
  assert.equal(lastSeen.platformOf({}), '');
});

test('a request with no usable account writes nothing', async () => {
  lastSeen.touch({ user: {}, headers: {} });
  lastSeen.touch({ user: { userId: 'not-an-id', role: 'OWNER' }, headers: {} });
  lastSeen.touch({});
  await settle();

  assert.equal(writes.business.length, 0);
  assert.equal(writes.employee.length, 0);
});

test('a write that fails does not reach the request', async () => {
  failNext = true;
  assert.doesNotThrow(() => lastSeen.touch(request('6b11433e16d2a1528e3d7005', 'OWNER', 'ios')));
  await settle();
  assert.equal(writes.business.length, 0, 'the failed write recorded nothing');
});
