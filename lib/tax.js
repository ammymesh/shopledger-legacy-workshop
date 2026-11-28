var config = require('../config');
var { decimalParts, checkedPaisa, roundUnits } = require('./pricing-money');

function round2(n) {
  return Math.round((Number(n) + 1e-9) * 100) / 100;
}

exports.round2 = round2;

function numericRate(value) {
  if (typeof value === 'string' && /^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/.test(value.trim())) {
    value = Number(value);
  }
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
    ? value : null;
}

function percentAsFraction(rate) {
  var decimal = decimalParts(rate);
  return Number(String(decimal.units) + 'e' + (-decimal.scale - 2));
}

exports.explicitRate = function (value) {
  var rate = numericRate(value);
  return rate !== null && rate > 1 ? percentAsFraction(rate) : rate;
};

// Explicit decimal rates or percentages take precedence over HSN percentages.
exports.getRateForItem = function (item) {
  var explicit = exports.explicitRate(item?.gstRate);
  if (explicit !== null) return explicit;
  var slabs = config.tax.hsnSlabs;
  if (item?.hsn && slabs && Object.hasOwn(slabs, item.hsn)) {
    var slab = numericRate(slabs[item.hsn]);
    if (slab !== null) return percentAsFraction(slab);
  }
  var fallback = numericRate(config.tax.defaultRate);
  if (fallback === null || fallback > 1) throw new RangeError('Invalid default GST rate');
  return fallback;
};

exports.ratePercent = function (rate) {
  return Number((rate * 100).toPrecision(15));
};

exports.getSlabPercent = function (item) {
  return exports.ratePercent(exports.getRateForItem(item));
};

// Intra-state Maharashtra supply splits GST equally into CGST + SGST
exports.splitCgstSgst = function (taxAmount) {
  var decimal = decimalParts(taxAmount);
  var total = checkedPaisa(roundUnits(decimal.units, decimal.scale));
  var half = Math.ceil(total / 2);
  return {
    cgst: half / 100,
    sgst: (total - half) / 100
  };
};
