var express = require('express');
var store = require('../lib/store');
var inventory = require('../lib/inventory');
var checkoutItems = require('../lib/checkout-items');
var checkoutIdempotency = require('../lib/checkout-idempotency');
var pricing = require('../lib/pricing');
var coupons = require('../lib/coupons');
var orders = require('../lib/orders');
var ledger = require('../lib/ledger');

var router = express.Router();

router.get('/orders', function (req, res) {
  var db = store.read();
  var filters = {
    status: req.query.status || 'all',
    search: req.query.search || '',
    from: req.query.from || '',
    to: req.query.to || ''
  };
  res.json(orders.list(db, filters));
});

router.get('/orders/:id', function (req, res) {
  var db = store.read();
  var o = orders.get(db, req.params.id);
  if (!o) return res.status(404).json({ error: 'Order not found' });
  res.json(o);
});

router.post('/orders', async function (req, res, next) {
  try {
    var body = req.body || {};
    var key = req.headers?.['idempotency-key'];
    var attempt = key === undefined ? null : checkoutIdempotency.identify(key, body);
    if (attempt?.error) return res.status(400).json({ error: attempt.error });

    var result = await store.transact(function (db) {
      var saved = attempt && checkoutIdempotency.find(db, attempt);
      if (saved) {
        if (saved.fingerprint !== attempt.fingerprint) {
          return { status: 409, body: {
            error: 'Idempotency key already used for a different checkout',
            code: 'IDEMPOTENCY_CONFLICT'
          } };
        }
        return { status: saved.status, body: saved.body };
      }

      var status = body.status === undefined ? 'completed' : body.status;
      if (status !== 'pending' && status !== 'completed') {
        return { status: 400, body: { error: 'Initial order status must be pending or completed' } };
      }
      var resolved = checkoutItems.resolve(db.products, body.items === undefined ? [] : body.items);
      if (resolved.error) return { status: 400, body: { error: resolved.error } };
      var items = resolved.items;
      if (!items.length) {
        return { status: 400, body: { error: 'Pick at least one item to place an order' } };
      }

      var stock = inventory.check(db.products, items);
      if (!stock.ok) {
        return { status: 409, body: { error: stock.msg } };
      }

      var sub = pricing.subtotal(items);
      var rawCoupon = coupons.normalizeCode(body.coupon);
      if (rawCoupon) {
        var checkCoupon = coupons.validate(rawCoupon, sub);
        if (!checkCoupon.valid) {
          return { status: 400, body: { error: checkCoupon.error } };
        }
      }

      var rule = coupons.getCoupon(rawCoupon);
      var totals = pricing.computeWithRule(items, rule);
      var billing = {
        version: 1,
        coupon: rule && { code: rule.code, type: rule.type, value: rule.value, minOrder: rule.minOrder, maxDiscount: rule.maxDiscount },
        lines: totals.lines
      };
      var paymentMode = (body.paymentMode || 'cash').toLowerCase();
      var customerName = (body.customer || '').trim() || 'Walk-in';
      var customerId = body.customerId ? Number(body.customerId) : null;

      if (customerId) {
        var custObj = ledger.findCustomer(db, customerId);
        if (custObj) {
          customerName = custObj.name;
        }
      }

      if (paymentMode === 'khata') {
        if (!customerId) {
          return { status: 400, body: { error: 'Select a registered Khata customer account for credit billing' } };
        }
        var khataRes = ledger.chargeOrderToKhata(db, customerId, totals.total);
        if (!khataRes.ok) {
          return { status: 409, body: { error: khataRes.error } };
        }
      }

      inventory.reserve(db.products, items);

      var order = orders.add(db, {
        customer: customerName,
        customerId: customerId,
        paymentMode: paymentMode,
        status: status,
        items: items,
        coupon: rawCoupon,
        billing: billing,
        subtotal: totals.subtotal,
        discount: totals.discount,
        tax: totals.tax,
        total: totals.total
      });

      store.appendAudit(db, 'ORDER_CREATED', 'Order #' + order.id + ' (' + customerName + ') ₹' + order.total.toFixed(2));
      if (attempt) checkoutIdempotency.record(db, attempt, 201, order);
      return { commit: true, status: 201, body: order };
    });
    res.status(result.status).json(result.body);
  } catch (error) {
    next(error);
  }
});

router.post('/orders/:id/dispatch', async function (req, res, next) {
  try {
    var result = await store.transact(function (db) {
      var dispatched = orders.dispatch(db, req.params.id);
      if (dispatched.error) return { status: dispatched.status, body: { error: dispatched.error } };

      if (dispatched.dispatched) {
        store.appendAudit(db, 'ORDER_DISPATCHED', 'Order #' + dispatched.order.id + ' dispatched');
      }
      return { commit: dispatched.dispatched, status: 200, body: dispatched };
    });
    res.status(result.status).json(result.body);
  } catch (error) {
    next(error);
  }
});

router.post('/orders/:id/cancel', async function (req, res, next) {
  try {
    var result = await store.transact(function (db) {
      var reason = (req.body && req.body.reason) ? req.body.reason : 'Cancelled from order desk';
      var result = orders.cancel(db, req.params.id, reason);

      if (!result.ok) {
        return { status: 400, body: { error: result.error } };
      }

      store.appendAudit(db, 'ORDER_CANCELLED', 'Order #' + result.order.id + ' cancelled');
      return { commit: true, status: 200, body: result.order };
    });
    res.status(result.status).json(result.body);
  } catch (error) {
    next(error);
  }
});

module.exports = router;
