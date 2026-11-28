var tax = require('./tax');
var coupons = require('./coupons');

var { maxPaisa: MAX_PAISA, decimalParts, checkedPaisa, roundUnits } = require('./pricing-money');

function round2(n) {
  return Math.round((Number(n) + 1e-9) * 100) / 100;
}

exports.round2 = round2;

function paisa(value) {
  var cents = Math.round((value + 1e-9) * 100);
  if (!Number.isSafeInteger(cents) || cents < 0 || cents > MAX_PAISA) {
    throw new RangeError('Pricing amount is outside the supported range');
  }
  return cents;
}

function byRemainder(a, b) {
  if (a.remainder !== b.remainder) return a.remainder > b.remainder ? -1 : 1;
  return a.index - b.index;
}

function grossAmounts(items) {
  var values = items.map(item => {
    var price = Number(item.price);
    var qty = Number(item.qty);
    if (!Number.isFinite(price) || price < 0 || !Number.isSafeInteger(qty) || qty < 1) {
      throw new RangeError('Invalid catalog price or quantity');
    }
    var parts = decimalParts(price);
    return { units: parts.units * BigInt(qty), scale: parts.scale };
  });
  var scale = values.reduce((max, value) => Math.max(max, value.scale), 9);
  var units = values.map(value => value.units * 10n ** BigInt(scale - value.scale));
  return { scale: scale, units: units, subtotal: checkedPaisa(roundUnits(units.reduce((a, b) => a + b, 0n), scale)) };
}

exports.subtotal = function (items) { return grossAmounts(items).subtotal / 100; };

exports.discount = function (subtotal, code) {
  return coupons.calculateDiscount(subtotal, code);
};

function grossPaisa({ scale, units, subtotal }) {
  var gross = units.map(value => checkedPaisa(roundUnits(value, scale)));
  if (gross.reduce((sum, value) => sum + value, 0) === subtotal) return gross;

  // Reconcile fractional-paisa catalog prices to the rounded cart subtotal.
  var cent = 10n ** BigInt(scale - 2);
  var fractions = units.map((value, index) => {
    gross[index] = Number(value / cent);
    return { remainder: value % cent, index: index };
  });
  var remaining = subtotal - gross.reduce((sum, value) => sum + value, 0);
  fractions.sort(byRemainder).slice(0, remaining).forEach(({ index }) => { gross[index]++; });
  return gross;
}

function allocateDiscount(gross, subtotal, discount) {
  if (discount === 0) return gross.map(() => 0);
  if (discount > subtotal) throw new RangeError('Coupon discount exceeds subtotal');

  var denominator = BigInt(subtotal);
  var discounts = [];
  var remaining = discount;
  var proportions = gross.map((amount, index) => {
    var numerator = BigInt(amount) * BigInt(discount);
    var share = Number(numerator / denominator);
    discounts[index] = share;
    remaining -= share;
    return { remainder: numerator % denominator, index: index };
  });
  proportions.sort(byRemainder).slice(0, remaining).forEach(({ index }) => { discounts[index]++; });
  return discounts;
}

exports.computeWithRule = function (items, couponRule) {
  var amounts = grossAmounts(items);
  var sub = amounts.subtotal;
  var disc = paisa(coupons.discountForRule(sub / 100, couponRule));
  var gross = grossPaisa(amounts);
  var discounts = allocateDiscount(gross, sub, disc);
  var totalTax = 0;
  var lines = items.map((item, index) => {
    var taxable = gross[index] - discounts[index];
    var rate = tax.getRateForItem(item);
    var taxRate = decimalParts(rate);
    var lineTax = checkedPaisa(roundUnits(BigInt(taxable) * taxRate.units, taxRate.scale + 2));
    totalTax += lineTax;
    return {
      id: item.id,
      name: item.name,
      hsn: item.hsn || '',
      gstRate: rate,
      gstPercent: tax.ratePercent(rate),
      gross: gross[index] / 100,
      discount: discounts[index] / 100,
      taxable: taxable / 100,
      tax: lineTax / 100,
      net: (taxable + lineTax) / 100
    };
  });

  var taxable = sub - disc;
  if (taxable + totalTax > MAX_PAISA) throw new RangeError('Order total is outside the supported range');
  var split = tax.splitCgstSgst(totalTax / 100);
  return {
    subtotal: sub / 100,
    discount: disc / 100,
    taxable: taxable / 100,
    tax: totalTax / 100,
    cgst: split.cgst,
    sgst: split.sgst,
    total: (taxable + totalTax) / 100,
    lines: lines
  };
};

exports.computeTotals = function (items, code) {
  return exports.computeWithRule(items, coupons.getCoupon(code));
};
