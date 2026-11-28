var config = require('../config');

var { decimalParts, roundUnits } = require('./pricing-money');

exports.normalizeCode = function (code) {
  if (!code) return '';
  return String(code).trim().toUpperCase();
};

exports.getCoupon = function (code) {
  var clean = exports.normalizeCode(code);
  if (!clean) return null;
  var c = config.coupons[clean];
  if (!c || c.active === false) return null;
  return {
    code: clean,
    type: c.type,
    value: Number(c.value),
    minOrder: Number(c.minOrder || 0),
    maxDiscount: c.maxDiscount ? Number(c.maxDiscount) : null,
    description: c.description || ''
  };
};

exports.validate = function (code, subtotal) {
  var clean = exports.normalizeCode(code);
  if (!clean) return { valid: true, code: '', discount: 0 };

  var c = config.coupons[clean];
  if (!c) {
    return { valid: false, error: 'Invalid coupon code: ' + clean };
  }
  if (c.active === false) {
    return { valid: false, error: 'Coupon ' + clean + ' has expired' };
  }
  if (c.minOrder && subtotal < c.minOrder) {
    return {
      valid: false,
      error: 'Coupon ' + clean + ' requires a minimum order subtotal of ₹' + c.minOrder
    };
  }

  var disc = exports.calculateDiscount(subtotal, clean);
  return {
    valid: true,
    code: clean,
    discount: disc,
    coupon: c
  };
};

exports.calculateDiscount = function (subtotal, code) {
  return exports.discountForRule(subtotal, exports.getCoupon(code));
};

exports.discountForRule = function (subtotal, c) {
  if (!c || subtotal <= 0) return 0;
  if (c.minOrder && subtotal < c.minOrder) return 0;

  function cents(value) {
    var decimal = decimalParts(value);
    return roundUnits(decimal.units, decimal.scale);
  }

  if (!Number.isFinite(c.value) || c.value < 0) throw new RangeError('Invalid coupon amount');
  var subtotalCents = cents(subtotal);
  var discount = 0n;
  if (c.type === 'percent') {
    var percent = decimalParts(c.value);
    discount = roundUnits(subtotalCents * percent.units, percent.scale + 4);
    if (c.maxDiscount != null) {
      if (!Number.isFinite(c.maxDiscount) || c.maxDiscount < 0) throw new RangeError('Invalid coupon cap');
      var cap = cents(c.maxDiscount);
      if (discount > cap) discount = cap;
    }
  } else if (c.type === 'flat') {
    discount = cents(c.value);
  } else {
    throw new RangeError('Invalid coupon type');
  }
  return Number(discount > subtotalCents ? subtotalCents : discount) / 100;
};

exports.listActive = function () {
  var result = [];
  var keys = Object.keys(config.coupons || {});
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    var c = config.coupons[k];
    if (c && c.active !== false) {
      result.push({
        code: k,
        type: c.type,
        value: c.value,
        minOrder: c.minOrder || 0,
        maxDiscount: c.maxDiscount || null,
        description: c.description || ''
      });
    }
  }
  return result;
};
