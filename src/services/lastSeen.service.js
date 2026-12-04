/**
 * When each account was last seen using the app, and on which kind of phone.
 *
 * Every authenticated request says who is asking, so the visit is already in
 * front of us: there is no need for the app to report in separately, and no
 * "I'm here" call to forget to make. The app names its platform in
 * X-Client-Platform ("ios" or "android"), which is the only thing a request
 * does not already carry.
 *
 * Written straight onto the account (business_users, or employees for an
 * employee), because that is where anyone asking "who is still using this?"
 * is already looking. One field for the moment, one for the platform — not a
 * row per visit, which would be a second scan history nobody asked for
 * (owner, 4 Dec 2026).
 *
 * At most one write per account per WRITE_EVERY_MS. A shop at the counter
 * makes a request every few seconds, and "last seen" is not worth a write
 * each time; what it answers — today, this week, months ago — survives being
 * a few minutes stale.
 */

const mongoose = require('mongoose');

const BusinessUser = require('../models/businessUser.model');
const Employee = require('../models/employee.model');

const WRITE_EVERY_MS = 5 * 60 * 1000;

/** The platforms the app may claim to be; anything else is not recorded. */
const PLATFORMS = new Set(['ios', 'android', 'web']);

// userId -> the moment we last wrote for them. In memory, so a restart
// writes once more per account than it had to, which costs nothing.
const writtenAt = new Map();

// A long-running server would otherwise hold every account that ever called
// it. Dropping the stale half is enough to keep this a cache, not a leak.
const MAX_TRACKED = 20_000;
function forgetOldest() {
  const cutoff = Date.now() - WRITE_EVERY_MS;
  for (const [id, at] of writtenAt) {
    if (at < cutoff) writtenAt.delete(id);
  }
  if (writtenAt.size > MAX_TRACKED) writtenAt.clear();
}

/** "ios" / "android" from the header, or '' when the client said nothing. */
function platformOf(req) {
  const claimed = String(req?.headers?.['x-client-platform'] || '').trim().toLowerCase();
  return PLATFORMS.has(claimed) ? claimed : '';
}

/**
 * Records this request as a visit. Never throws and never delays the
 * response: a failed write means one visit is not recorded, which is not a
 * reason to fail the request it came with.
 */
function touch(req) {
  const user = req?.user;
  const id = String(user?.userId || '').trim();
  if (!mongoose.isValidObjectId(id)) return;

  const now = Date.now();
  const last = writtenAt.get(id);
  if (last && now - last < WRITE_EVERY_MS) return;
  writtenAt.set(id, now);
  if (writtenAt.size > MAX_TRACKED) forgetOldest();

  const update = { lastSeenAt: new Date(now) };
  const platform = platformOf(req);
  // A client that names no platform leaves the last known one alone: the
  // shop's phone has not changed because one request came from elsewhere.
  if (platform) update.lastPlatform = platform;

  const isEmployee = String(user?.role || '').trim().toUpperCase() === 'EMP';
  const model = isEmployee ? Employee : BusinessUser;
  model
    .updateOne({ _id: id }, { $set: update })
    .catch((err) => console.warn('[LastSeen] could not record a visit:', err.message));
}

module.exports = { touch, platformOf, WRITE_EVERY_MS };
