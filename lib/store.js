var fs = require('fs');
var path = require('path');
var { randomUUID } = require('node:crypto');
var { setTimeout: delay } = require('node:timers/promises');

var DB_FILE = path.join(__dirname, '..', 'data', 'db.json');
var LOCK_FILE = DB_FILE + '.lock';
var LOCK_WAIT_MS = 500;
var LOCK_RETRY_MS = 20;

function ensureStructure(db) {
  if (!db.products) db.products = [];
  if (!db.orders) db.orders = [];
  if (!db.customers) db.customers = [];
  if (!db.settlements) db.settlements = [];
  if (!db.auditLog) db.auditLog = [];
  if (!db.nextOrderId) db.nextOrderId = 1001;
  if (!db.nextSettlementId) db.nextSettlementId = 501;
  return db;
}

exports.read = function () {
  var raw = fs.readFileSync(DB_FILE, 'utf8');
  var parsed = JSON.parse(raw);
  return ensureStructure(parsed);
};

async function acquireLock() {
  var deadline = performance.now() + LOCK_WAIT_MS;
  var owner = JSON.stringify({ pid: process.pid, token: randomUUID() });
  for (;;) {
    var fd;
    try {
      fd = fs.openSync(LOCK_FILE, 'wx');
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      var remaining = deadline - performance.now();
      if (remaining <= 0) {
        var busy = new Error('Datastore is busy or requires offline lock recovery');
        busy.status = 503;
        throw busy;
      }
      await delay(Math.min(LOCK_RETRY_MS, remaining));
      continue;
    }

    // Leave an incomplete lock in place if owner metadata cannot be recorded.
    try {
      fs.writeFileSync(fd, owner);
    } finally {
      fs.closeSync(fd);
    }
    return owner;
  }
}

function verifyOwnership(owner) {
  if (fs.readFileSync(LOCK_FILE, 'utf8') !== owner) {
    throw new Error('Datastore lock ownership changed');
  }
}

function releaseLock(owner) {
  // Other writers never replace a lock. Offline recovery requires all writers stopped.
  verifyOwnership(owner);
  fs.unlinkSync(LOCK_FILE);
}

function publish(db) {
  var json = JSON.stringify(db, null, 2);
  var temporary = DB_FILE + '.' + randomUUID() + '.tmp';
  var fd = fs.openSync(temporary, 'wx');
  try {
    try {
      fs.writeFileSync(fd, json);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, DB_FILE);
  } catch (error) {
    try {
      fs.unlinkSync(temporary);
    } catch (cleanupError) {
      process.emitWarning('Could not remove datastore temporary file ' + temporary + ': ' + cleanupError.message);
    }
    throw error;
  }
}

exports.transact = async function (mutate) {
  var owner = await acquireLock();
  try {
    var db = exports.read();
    var result = await mutate(db);
    if (result.commit === true) {
      verifyOwnership(owner);
      publish(db);
    }
    return result;
  } finally {
    try {
      releaseLock(owner);
    } catch (error) {
      // A cleanup error after publication must not turn a committed operation into a failure.
      process.emitWarning('Could not release datastore lock: ' + error.message);
    }
  }
};

exports.appendAudit = function (db, action, details) {
  if (!db.auditLog) db.auditLog = [];
  db.auditLog.unshift({
    ts: new Date().toISOString(),
    action: action,
    details: details || ''
  });
  if (db.auditLog.length > 100) {
    db.auditLog = db.auditLog.slice(0, 100);
  }
};
