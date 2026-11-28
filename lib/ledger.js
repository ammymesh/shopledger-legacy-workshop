var dates = require('./dates');

var DEFAULT_CREDIT_LIMIT = 5000;
// Below this bound, consecutive whole-paisa amounts remain distinct as rupee numbers.
var MAX_PAISA = 2 ** 52 - 1;
var DECIMAL = /^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/;

function creditLimit(value) {
  if (value == null) return DEFAULT_CREDIT_LIMIT;
  if (typeof value === 'string' && DECIMAL.test(value.trim())) value = Number(value);
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value === 0 ? 0 : value;
}

function wholePaisa(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return NaN;
  var text = String(value).trim();
  if (!DECIMAL.test(text)) return NaN;
  var [rupees, fraction = ''] = text.split('.');
  if (/[^0]/.test(fraction.slice(2))) return NaN;
  var paisa = Number(rupees + fraction.slice(0, 2).padEnd(2, '0'));
  return Number.isSafeInteger(paisa) && paisa <= MAX_PAISA ? paisa : NaN;
}

// The token is a JSON number before conversion to a binary floating-point value.
exports.isWholePaisaToken = function (token) {
  if (token.startsWith('-')) return false;
  var [coefficient, exponent = '0'] = token.toLowerCase().split('e');
  var [integer, fraction = ''] = coefficient.split('.');
  var digits = (integer + fraction).replace(/^0+/, '');
  if (!digits) return false;

  // Scan trailing zeros once and bound the digit count before copying or padding.
  var significantLength = digits.length;
  while (digits[significantLength - 1] === '0') significantLength--;
  var shift = Number(exponent) - fraction.length + digits.length - significantLength + 2;
  return Number.isSafeInteger(shift) && shift >= 0 && significantLength + shift <= 16 &&
    Number(digits.slice(0, significantLength) + '0'.repeat(shift)) <= MAX_PAISA;
};

function decimalParts(value) {
  var [coefficient, exponent = '0'] = String(value).trim().toLowerCase().split('e');
  var [integer, fraction = ''] = coefficient.split('.');
  return { units: BigInt(integer + fraction), scale: fraction.length - Number(exponent) };
}

function scaledUnits(parts, scale) {
  return parts.units * 10n ** BigInt(scale - parts.scale);
}

function storedDecimalParts(value) {
  var numeric = storedFinancialNumber(value);
  if (!Number.isFinite(numeric)) return null;

  var text = typeof value === 'string' ? value.trim() : '';
  var isDecimal = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:e[+-]?[0-9]+)?$/i.test(text);
  if (isDecimal && (text.length > 1024 || Math.abs(Number(text.toLowerCase().split('e')[1] || '0')) > 1000)) {
    return null;
  }
  return decimalParts(isDecimal ? text : numeric);
}

function addSettlement(storedTotal, paisa) {
  var prior = storedDecimalParts(storedTotal);
  if (!prior) return NaN;
  // Carry a historical fractional remainder at its existing precision.
  var scale = Math.max(2, prior.scale);
  var factor = 10n ** BigInt(scale - 2);
  var priorUnits = scaledUnits(prior, scale);
  var total = priorUnits + BigInt(paisa) * factor;
  var upper = BigInt(MAX_PAISA) * factor;
  if (priorUnits < -upper || priorUnits > upper ||
      total < -upper || total > upper) return NaN;

  var value = Number(String(total) + 'e-' + scale);
  var stored = decimalParts(value);
  var comparisonScale = Math.max(stored.scale, scale);
  return scaledUnits(stored, comparisonScale) === scaledUnits({ units: total, scale: scale }, comparisonScale)
    ? value : NaN;
}

function financialNumber(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim()) return Number(value);
  return NaN;
}

function storedFinancialNumber(value = 0) {
  return financialNumber(value);
}

function roundDifference(amount, adjustment, subtract) {
  var left = storedDecimalParts(amount);
  var right = storedDecimalParts(adjustment);
  if (!left || !right) return NaN;
  var scale = Math.max(9, left.scale, right.scale);
  var change = scaledUnits(right, scale);
  return roundedRupees(scaledUnits(left, scale) + (subtract ? -change : change), scale);
}

function customerBalance(customer, totalBilled, totalSettled) {
  var [openingParts, billedParts, settledParts] =
    [customer.openingBalance, totalBilled, totalSettled].map(storedDecimalParts);
  if (!openingParts || !billedParts || !settledParts) return NaN;

  // Match the historical rounding convention without binary cancellation or cent drift.
  var scale = Math.max(9, openingParts.scale, billedParts.scale, settledParts.scale);
  var sum = scaledUnits(openingParts, scale) + scaledUnits(billedParts, scale) - scaledUnits(settledParts, scale);
  return roundedRupees(sum, scale);
}

function roundedRupees(sum, scale) {
  var cent = 10n ** BigInt(scale - 2);
  var shifted = sum + 10n ** BigInt(scale - 9) + cent / 2n;
  var rounded = shifted / cent;
  if (shifted < 0n && shifted % cent !== 0n) rounded--;
  return Number(String(rounded) + 'e-2');
}

function findCustomer(db, id) {
  if (!id || !db.customers) return null;
  for (var i = 0; i < db.customers.length; i++) {
    if (db.customers[i].id == id) return db.customers[i];
  }
  return null;
}

exports.findCustomer = findCustomer;

exports.listCustomers = function (db) {
  return (db.customers || []).map(function (c) {
    return {
      id: c.id,
      name: c.name,
      phone: c.phone,
      type: c.type || 'Retail',
      gstin: c.gstin || '',
      creditLimit: creditLimit(c.creditLimit),
      openingBalance: c.openingBalance === undefined ? 0 : c.openingBalance,
      totalBilled: c.totalBilled === undefined ? 0 : c.totalBilled,
      totalSettled: c.totalSettled === undefined ? 0 : c.totalSettled,
      balance: customerBalance(c, c.totalBilled, c.totalSettled)
    };
  });
};

// Called when an order is placed with paymentMode === 'khata'
exports.chargeOrderToKhata = function (db, customerId, orderTotal) {
  var c = findCustomer(db, customerId);
  if (!c) return { ok: false, error: 'Customer account not found for Khata billing' };

  var totalBilled = roundDifference(c.totalBilled, financialNumber(orderTotal), false);
  var balance = customerBalance(c, totalBilled, c.totalSettled);
  if (!Number.isFinite(totalBilled) || !Number.isFinite(balance)) {
    return { ok: false, error: 'Charge would result in an invalid Khata balance or total' };
  }

  var limit = creditLimit(c.creditLimit);
  if (limit === null) return { ok: false, error: 'Invalid Khata credit limit for ' + c.name };
  if (balance > limit) {
    return {
      ok: false,
      error: 'Khata credit limit exceeded for ' + c.name + ' (Limit: ₹' + limit + ', Projected: ₹' + balance.toFixed(2) + ')'
    };
  }

  c.totalBilled = totalBilled;
  c.balance = balance;
  return { ok: true, customer: c };
};

exports.reverseOrderDebit = function (db, customerId, orderTotal) {
  var c = findCustomer(db, customerId);
  if (!c) return { ok: true };
  var remaining = roundDifference(c.totalBilled, financialNumber(orderTotal), true);
  var totalBilled = Math.max(0, remaining);
  var balance = customerBalance(c, totalBilled, c.totalSettled);
  if (!Number.isFinite(remaining) || !Number.isFinite(balance)) {
    return { ok: false, error: 'Reversal would result in an invalid Khata balance or total' };
  }

  c.totalBilled = totalBilled;
  c.balance = balance;
  return { ok: true };
};

// Records a customer payment settling their outstanding Khata balance
exports.recordSettlement = function (db, customerId, amount, mode, note) {
  var c = findCustomer(db, customerId);
  if (!c) return { ok: false, error: 'Customer not found' };

  var paisa = wholePaisa(amount);
  if (!Number.isFinite(paisa) || paisa <= 0) {
    var submitted = financialNumber(amount);
    var error = submitted > 0 && Number.isFinite(submitted)
      ? 'Settlement amount must be a supported whole-paisa decimal'
      : 'Settlement amount must be greater than zero';
    return { ok: false, error: error };
  }

  var payment = paisa / 100;
  var totalSettled = addSettlement(c.totalSettled, paisa);
  var balance = customerBalance(c, c.totalBilled, totalSettled);
  if (!Number.isFinite(totalSettled) || !Number.isFinite(balance) || Math.abs(balance) > MAX_PAISA / 100) {
    return { ok: false, error: 'Settlement would result in an invalid Khata balance or total' };
  }

  c.totalSettled = totalSettled;
  c.balance = balance;

  var entry = {
    id: db.nextSettlementId++,
    customerId: c.id,
    customerName: c.name,
    date: dates.today(),
    amount: payment,
    mode: mode || 'upi',
    note: note || 'Khata settlement'
  };

  if (!db.settlements) db.settlements = [];
  db.settlements.unshift(entry);

  return {
    ok: true,
    settlement: entry,
    customer: c
  };
};
