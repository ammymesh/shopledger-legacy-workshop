var { createHash } = require('node:crypto');

var MAX_PAYLOAD_BYTES = 100 * 1024;
var MAX_PAYLOAD_DEPTH = 32;

function canonicalJson(value, depth) {
  if (depth > MAX_PAYLOAD_DEPTH) throw new RangeError('Idempotent checkout payload is too deeply nested');
  if (Array.isArray(value)) {
    return '[' + value.map(item => canonicalJson(item, depth + 1)).join(',') + ']';
  }
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ':' + canonicalJson(value[key], depth + 1)
    ).join(',') + '}';
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new RangeError('Idempotent checkout payload must contain finite numbers');
  }
  return JSON.stringify(value);
}

exports.identify = function (key, body, namespace = 'checkout') {
  if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(key)) {
    return { error: 'Idempotency-Key must contain 1 to 128 letters, digits, underscores or hyphens' };
  }
  var canonical;
  try {
    canonical = canonicalJson(body, 0);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { error: error.message.replace('checkout', namespace) };
  }
  if (Buffer.byteLength(canonical, 'utf8') > MAX_PAYLOAD_BYTES) {
    return { error: 'Idempotent ' + namespace + ' payload exceeds 100 KiB' };
  }
  return {
    namespace: namespace,
    slot: ':' + key,
    fingerprint: createHash('sha256').update(canonical).digest('hex')
  };
};

exports.find = function (db, attempt) {
  var records = db.idempotency?.[attempt.namespace];
  if (records && Object.hasOwn(records, attempt.slot)) return records[attempt.slot];
};

exports.record = function (db, attempt, status, body) {
  db.idempotency ??= {};
  db.idempotency[attempt.namespace] ??= {};
  db.idempotency[attempt.namespace][attempt.slot] = { fingerprint: attempt.fingerprint, status: status, body: body };
};
