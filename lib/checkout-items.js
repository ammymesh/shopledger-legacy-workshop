var inventory = require('./inventory');
var tax = require('./tax');

exports.resolve = function (products, lines) {
  if (!Array.isArray(lines)) return { error: 'Order items must be an array' };

  var items = [];
  var quantities = new Map();
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    var quantity = line && line.qty;
    if (typeof quantity === 'string' && /^[0-9]+$/.test(quantity.trim())) {
      quantity = Number(quantity.trim());
    }
    if (!Number.isSafeInteger(quantity) || quantity < 1) {
      return { error: 'Invalid quantity on item ' + (i + 1) + ': expected a positive safe integer' };
    }

    var product = inventory.find(products, line.id);
    if (!product) return { error: 'Unknown product ID ' + line.id };

    var total = (quantities.get(product) ?? 0) + quantity;
    if (!Number.isSafeInteger(total)) {
      return { error: 'Invalid total quantity for product ' + product.id + ': exceeds the safe integer range' };
    }
    quantities.set(product, total);
    items.push({
      id: product.id,
      sku: product.sku,
      name: product.name,
      hsn: product.hsn,
      price: product.price,
      gstRate: tax.getRateForItem(product),
      qty: quantity
    });
  }
  return { items: items };
};
