var express = require('express');
var bodyParser = require('body-parser');
var path = require('path');
var { createRequire } = require('node:module');

var config = require('./config');
var store = require('./lib/store');
var orders = require('./lib/orders');
var invoice = require('./lib/invoice');
var ledger = require('./lib/ledger');
var exactJson = require('./lib/exact-json');

var productRoutes = require('./routes/products');
var orderRoutes = require('./routes/orders');
var customerRoutes = require('./routes/customers');
var reportRoutes = require('./routes/reports');

var app = express();

// Decode the same bytes with body-parser's installed decoder, including its BOM handling.
var jsonDecoder = createRequire(require.resolve('body-parser'))('iconv-lite');
// Keep the original JSON only on routes that validate exact numeric tokens.
var wireJson = bodyParser.json({
  verify: function (req, res, buffer, encoding) {
    req.wireJson = jsonDecoder.decode(buffer, encoding);
  }
});

app.post('/api/customers/:id/settle', wireJson, function (req, res, next) {
  var source = req.wireJson;
  delete req.wireJson;
  if (!source || !req.body || Array.isArray(req.body)) return next();

  // The parser already validated the JSON grammar. Walk its tokens by container depth so
  // nested amounts and text that looks like JSON cannot be mistaken for the root amount.
  var tokens = exactJson.tokens(source);
  var depth = 0;
  var previous;
  var amount;
  for (var [token] of tokens) {
    if (depth === 1 && (previous === '{' || previous === ',') &&
        token.startsWith('"') && JSON.parse(token) === 'amount') {
      if (amount !== undefined) return res.status(400).json({ error: 'Settlement amount must appear only once' });
      tokens.next(); // colon
      amount = tokens.next().value[0];
      token = amount;
    }
    if (token === '{' || token === '[') depth++;
    if (token === '}' || token === ']') depth--;
    previous = token;
  }
  if (typeof req.body.amount === 'number' && Number.isFinite(req.body.amount) &&
      req.body.amount > 0 && (amount === undefined || !ledger.isWholePaisaToken(amount))) {
    return res.status(400).json({ error: 'Settlement amount must be a supported whole-paisa decimal' });
  }
  next();
});

app.post(['/api/pricing/preview', '/api/orders'], wireJson, function (req, res, next) {
  var source = req.wireJson;
  delete req.wireJson;
  if (!source || !req.body || Array.isArray(req.body)) return next();

  var error = exactJson.quantityError(source);
  if (error) return res.status(400).json({ error: error });
  next();
});

app.use(bodyParser.json());
app.use(express.static(path.join(__dirname, 'public')));

app.use('/api', productRoutes);
app.use('/api', orderRoutes);
app.use('/api', customerRoutes);
app.use('/api', reportRoutes);

// Added Nov 2021 (Neha): Printable HTML invoice view for the accountant
app.get('/orders/:id/invoice', function (req, res) {
  var db = store.read();
  var o = orders.get(db, req.params.id);
  if (!o) return res.status(404).send('Order not found');
  res.send(invoice.render(o));
});

// app.get('/api/orders/:id/pdf', function (req, res) { ... });  // never finished

if (require.main === module) {
  app.listen(config.port, function () {
    console.log('ShopLedger listening on http://localhost:' + config.port);
  });
}

module.exports = app;
