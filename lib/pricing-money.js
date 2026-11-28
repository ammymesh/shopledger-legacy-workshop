var MAX_PAISA = 2 ** 51 - 1;

function decimalParts(value) {
  var [coefficient, exponent = '0'] = String(value).split('e');
  var [integer, fraction = ''] = coefficient.split('.');
  return { units: BigInt(integer + fraction), scale: fraction.length - Number(exponent) };
}

function checkedPaisa(value) {
  if (value < 0n || value > BigInt(MAX_PAISA)) throw new RangeError('Pricing amount is outside the supported range');
  return Number(value);
}

function roundUnits(units, scale) {
  var floorScale = Math.max(scale, 9);
  var cent = 10n ** BigInt(floorScale - 2);
  var epsilon = 10n ** BigInt(floorScale - 9);
  return (units * 10n ** BigInt(floorScale - scale) + epsilon + cent / 2n) / cent;
}

exports.maxPaisa = MAX_PAISA;
exports.decimalParts = decimalParts;
exports.checkedPaisa = checkedPaisa;
exports.roundUnits = roundUnits;
