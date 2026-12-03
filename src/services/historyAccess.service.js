const mongoose = require('mongoose');
const Employee = require('../models/employee.model');
const { isOwnerRole } = require('./userScope.service');

/**
 * What a session may see on History: which of the lists, and whose work.
 *
 * The owner sees every list and the whole shop's work. An employee sees the
 * lists their owner ticked under "History — what the employee can see in
 * their app", and their own work unless the owner chose all employees'
 * (owner, 3 Dec 2026).
 *
 * A record written before that section existed carries none of these keys,
 * and keeps what such an employee could already see: all four lists, their
 * own work only. So a missing key reads as true for a list and false for
 * the scope, never as "hide everything".
 */

const OWNER_ACCESS = Object.freeze({
  scans: true,
  wishlist: true,
  checkouts: true,
  estimates: true,
  seesAllWork: true,
});

const readFlag = (permissions, key, fallback) => {
  const value = permissions?.get?.(key);
  return typeof value === 'boolean' ? value : fallback;
};

async function historyAccessFor(user) {
  if (isOwnerRole(user?.role)) return OWNER_ACCESS;

  const id = String(user?.userId || '').trim();
  if (!mongoose.isValidObjectId(id)) return OWNER_ACCESS;

  const employee = await Employee.findById(id).select('permissions').lean({ getters: false });
  // lean() hands back a plain object, so the Map is a plain object too.
  const raw = employee?.permissions;
  const permissions = raw instanceof Map ? raw : new Map(Object.entries(raw || {}));

  return {
    scans: readFlag(permissions, 'historyTag', true),
    wishlist: readFlag(permissions, 'historyWishlist', true),
    checkouts: readFlag(permissions, 'historyCart', true),
    estimates: readFlag(permissions, 'historyEstimate', true),
    seesAllWork: readFlag(permissions, 'historyAllEmployees', false),
  };
}

module.exports = { historyAccessFor, OWNER_ACCESS };
