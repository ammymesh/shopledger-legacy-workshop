// Call only after body-parser has accepted the JSON grammar.
exports.tokens = function (source) {
  return source.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null/g);
};

function isPositiveSafeInteger(token) {
  if (token.startsWith('-')) return false;

  var [coefficient, exponent = '0'] = token.toLowerCase().split('e');
  var [integer, fraction = ''] = coefficient.split('.');
  var digits = (integer + fraction).replace(/^0+/, '');
  if (!digits) return false;

  var significantLength = digits.length;
  while (digits[significantLength - 1] === '0') significantLength--;
  var shift = Number(exponent) - fraction.length + digits.length - significantLength;

  // Bound the final digit count before appending any exponent-driven zeros.
  return Number.isSafeInteger(shift) && shift >= 0 && significantLength + shift <= 16 &&
    Number.isSafeInteger(Number(digits.slice(0, significantLength) + '0'.repeat(shift)));
}

exports.quantityError = function (source) {
  var tokens = exports.tokens(source);
  var depth = 0;
  var previous;
  var seenItems = false;
  var inItems = false;
  var inItem = false;
  var seenQuantity = false;
  var itemNumber = 0;

  for (var [token] of tokens) {
    var atField = (previous === '{' || previous === ',') && token.startsWith('"');
    if (depth === 1 && atField && JSON.parse(token) === 'items') {
      if (seenItems) return 'Order items must appear only once';
      seenItems = true;
      tokens.next(); // colon
      token = tokens.next().value[0];
      inItems = token === '[';
    } else if (inItems && depth === 2 && (previous === '[' || previous === ',') && token !== ']') {
      itemNumber++;
      inItem = token === '{';
      seenQuantity = false;
    } else if (inItem && depth === 3 && atField && JSON.parse(token) === 'qty') {
      if (seenQuantity) return 'Quantity on item ' + itemNumber + ' must appear only once';
      seenQuantity = true;
      tokens.next(); // colon
      token = tokens.next().value[0];
      if ((token[0] === '-' || (token[0] >= '0' && token[0] <= '9')) && !isPositiveSafeInteger(token)) {
        return 'Invalid quantity on item ' + itemNumber + ': expected a positive safe integer';
      }
    }

    if (token === '{' || token === '[') depth++;
    if (token === '}' || token === ']') {
      if (depth === 3) inItem = false;
      if (depth === 2) inItems = false;
      depth--;
    }
    previous = token;
  }
};
