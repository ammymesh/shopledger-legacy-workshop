var express = require('express');
var store = require('../lib/store');
var ledger = require('../lib/ledger');
var idempotency = require('../lib/checkout-idempotency');

var router = express.Router();

router.get('/customers', function (req, res) {
  var db = store.read();
  res.json({
    customers: ledger.listCustomers(db),
    settlements: (db.settlements || []).slice(0, 25)
  });
});

router.post('/customers/:id/settle', async function (req, res, next) {
  try {
    var body = req.body || {};
    var key = req.headers?.['idempotency-key'];
    var attempt = key === undefined ? null : idempotency.identify(key, { customerId: req.params.id, body: body }, 'settlement');
    if (attempt?.error) return res.status(400).json({ error: attempt.error });

    var result = await store.transact(function (db) {
      var saved = attempt && idempotency.find(db, attempt);
      if (saved) {
        if (saved.fingerprint !== attempt.fingerprint) {
          return { status: 409, body: {
            error: 'Idempotency key already used for a different settlement',
            code: 'IDEMPOTENCY_CONFLICT'
          } };
        }
        return { status: saved.status, body: saved.body };
      }

      // Pass amount directly from request payload
      var result = ledger.recordSettlement(
        db,
        req.params.id,
        body.amount,
        body.mode || 'upi',
        body.note || ''
      );

      if (!result.ok) {
        return { status: 400, body: { error: result.error } };
      }

      store.appendAudit(
        db,
        'KHATA_SETTLEMENT',
        result.customer.name + ' settled ₹' + result.settlement.amount + ' via ' + result.settlement.mode.toUpperCase()
      );
      if (attempt) idempotency.record(db, attempt, 201, result);
      return { commit: true, status: 201, body: result };
    });
    res.status(result.status).json(result.body);
  } catch (error) {
    next(error);
  }
});

module.exports = router;
