const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const workspace = path.join(__dirname, '..');
const config = require('../config');
const pricing = require('../lib/pricing');
const invoice = require('../lib/invoice');
const reports = require('../lib/reports');

function fixture(t, products) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shopledger-d-test-'));
  const closeWorkers = [];
  t.after(async () => {
    await Promise.all(closeWorkers.map(close => close()));
    assert.equal(path.dirname(root), os.tmpdir());
    assert.match(path.basename(root), /^shopledger-d-test-/);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const file of ['server.js', 'config.js', 'routes', 'lib']) {
    fs.cpSync(path.join(workspace, file), path.join(root, file), { recursive: true });
  }
  const data = path.join(root, 'data');
  fs.mkdirSync(data);
  const file = path.join(data, 'db.json');
  fs.writeFileSync(file, JSON.stringify({
    products: products.map(product => ({ price: 100, stock: 30, ...product })),
    customers: [{ id: 1, name: 'Synthetic customer', creditLimit: 5000, openingBalance: 100 }]
  }));
  return {
    root, closeWorkers, snapshot: () => fs.readFileSync(file, 'utf8'),
    store: require(path.join(root, 'lib', 'store.js'))
  };
}

const workerCode = String.raw`
  const app = require('./server');
  const server = app.listen(0, '127.0.0.1', () => process.send({ type: 'ready', port: server.address().port }));
  process.on('message', msg => { if (msg === 'close') server.close(() => process.disconnect()); });
  process.on('disconnect', () => server.close());
`;

async function start(fixture) {
  const child = spawn(process.execPath, ['-e', workerCode], {
    cwd: fixture.root,
    env: { ...process.env, NODE_ENV: 'test', NODE_PATH: path.join(workspace, 'node_modules') },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc']
  });
  const exited = once(child, 'exit');
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    if (child.connected) child.send('close');
    const timer = setTimeout(() => child.kill(), 3000);
    try { await exited; }
    finally { clearTimeout(timer); }
  }
  fixture.closeWorkers.push(close);
  const messages = [];
  child.on('message', message => messages.push(message));
  async function message(type) {
    for (let i = 0; i < 500; i++) {
      const index = messages.findIndex(msg => msg.type === type);
      if (index !== -1) return messages.splice(index, 1)[0];
      if (child.exitCode !== null) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Worker did not send ' + type);
  }
  const { port } = await message('ready');
  async function post(route, body, key, headers = {}) {
    const response = await fetch('http://127.0.0.1:' + port + '/api' + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(key === undefined ? {} : { 'Idempotency-Key': key }), ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(6000)
    });
    const text = await response.text();
    return { status: response.status, body: response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text };
  }
  async function get(route) {
    const response = await fetch('http://127.0.0.1:' + port + route);
    assert.equal(response.status, 200);
    return response.headers.get('content-type').includes('json') ? response.json() : response.text();
  }
  return { post, get, close };
}

const products = [
  { id: 1, name: 'Explicit', hsn: '1006', gstRate: 12 },
  { id: 2, name: 'Zero', hsn: '1006', gstRate: 0 },
  { id: 3, name: 'HSN', hsn: '1006' },
  { id: 4, name: 'Default', hsn: 'unmapped' },
  { id: 5, name: 'Legacy string', hsn: '1006', gstRate: '0.12' },
  { id: 6, name: 'Unsupported', hsn: '1006', gstRate: '-1' }
];

test('B7 catalog, preview, checkout and invoice agree on authoritative GST precedence', async t => {
  const f = fixture(t, products);
  const app = await start(f);
  const body = { items: products.map(({ id }) => ({ id, qty: 1, gstRate: 99, price: 1 })), coupon: 'WELCOME' };
  const catalog = await app.get('/api/products');
  const preview = await app.post('/pricing/preview', body);
  const checkout = await app.post('/orders', body, 'gst-mixed');
  const expected = [12, 0, 5, 18, 12, 5];
  assert.equal(preview.status, 200);
  assert.equal(checkout.status, 201);
  assert.deepEqual({
    catalog: catalog.map(product => product.gstPercent),
    preview: preview.body.totals.lines.map(line => line.gstPercent),
    saved: checkout.body.items.map(line => line.gstRate)
  }, { catalog: expected, preview: expected, saved: expected.map(percent => percent / 100) });
  const priced = preview.body.totals;
  assert.deepEqual(priced.lines.map(line => [line.taxable, line.tax]), [[95, 11.4], [95, 0], [95, 4.75], [95, 17.1], [95, 11.4], [95, 4.75]]);
  assert.deepEqual([checkout.body.subtotal, checkout.body.discount, checkout.body.tax, checkout.body.total],
    [priced.subtotal, priced.discount, priced.tax, priced.total]);
  const saved = f.store.read().orders[0];
  const figures = invoice.computeInvoiceFigures(saved);
  assert.deepEqual(figures.rows.map(row => row.gstPercent), expected);
  assert.equal(figures.tax, 49.4);
  assert.match(await app.get('/orders/1001/invoice'), /12%/);
});

function paisa(value) { return Math.round(value * 100); }
function sum(lines, field) { return lines.reduce((total, line) => total + paisa(line[field]), 0); }

test('B8 original ₹50.05 WELCOME tie awards the residual paisa to the first line', () => {
  const items = [{ id: 1, qty: 1, price: 50.05, gstRate: 5 }, { id: 2, qty: 1, price: 50.05, gstRate: 12 }];
  const totals = pricing.computeTotals(items, 'WELCOME');
  assert.equal(totals.discount, 5.01);
  assert.deepEqual(totals.lines.map(line => line.discount), [2.51, 2.50]);
  assert.equal(sum(totals.lines, 'discount'), 501);
  assert.equal(sum(totals.lines, 'taxable'), paisa(totals.taxable));
  assert.equal(sum(totals.lines, 'net'), paisa(totals.total));
});

test('B8 apportions unequal remainders, duplicate lines, zero/full, flat and capped discounts', t => {
  config.coupons.TESTFULL = { type: 'flat', value: 1, minOrder: 0 };
  t.after(() => { delete config.coupons.TESTFULL; });
  const cases = [
    { code: 'WELCOME', prices: [0.04, 0.08, 0.17], discount: 0.01, shares: [0, 0, 0.01] },
    { code: 'FLAT50', prices: [100, 100, 100], discount: 50, shares: [16.67, 16.67, 16.66] },
    { code: 'SAVE10', prices: [1000, 600, 400], discount: 150, shares: [75, 45, 30] },
    { code: '', prices: [0.01, 0.02], discount: 0, shares: [0, 0] },
    { code: 'TESTFULL', prices: [0.01, 0.01, 0.02], discount: 0.04, shares: [0.01, 0.01, 0.02] }
  ];
  for (const { code, prices, discount, shares } of cases) {
    const items = prices.map((price, index) => ({ id: 1, qty: 1, price, gstRate: [5, 12, 18][index] }));
    const priced = pricing.computeTotals(items, code);
    assert.deepEqual(priced.lines.map(line => line.discount), shares, code);
    assert.equal(priced.discount, discount);
    assert.equal(sum(priced.lines, 'discount'), paisa(discount));
    assert.equal(sum(priced.lines, 'taxable'), paisa(priced.taxable));
    assert.equal(sum(priced.lines, 'tax'), paisa(priced.tax));
    assert.ok(priced.lines.every(line => line.discount >= 0 && line.discount <= line.gross && line.taxable >= 0));
  }
});

test('B8 whole-paisa header stays reconciled at a fractional catalog price boundary', () => {
  const items = [{ id: 1, qty: 1, price: 0.035 }, { id: 2, qty: 1, price: 0.035 }];
  const totals = pricing.computeTotals(items, '');
  assert.equal(totals.subtotal, 0.07);
  assert.deepEqual(totals.lines.map(line => line.gross), [0.04, 0.03]);
  assert.equal(sum(totals.lines, 'net'), paisa(totals.total));
});

test('R5 sale-time invoice survives product, HSN, default GST and coupon changes across restart', { timeout: 15000 }, async t => {
  const f = fixture(t, [
    { id: 1, name: 'Original HSN', hsn: '1006', price: 50.05 },
    { id: 2, name: 'Original default', hsn: 'unmapped', price: 50.05 }
  ]);
  const app = await start(f);
  const body = { items: [{ id: 1, qty: 1 }, { id: 2, qty: 1 }], coupon: 'WELCOME' };
  const placed = await app.post('/orders', body, 'historical');
  assert.equal(placed.status, 201);
  const original = await app.get('/orders/1001/invoice');
  const before = await app.get('/api/reports/gst-reconciliation');
  await app.close();
  const configPath = path.join(f.root, 'config.js');
  fs.appendFileSync(configPath, '\nmodule.exports.tax.defaultRate = 0.12;\nmodule.exports.tax.hsnSlabs["1006"] = 18;\ndelete module.exports.coupons.WELCOME;\n');
  await f.store.transact(db => {
    Object.assign(db.products[0], { name: 'Renamed', price: 999, gstRate: 0 });
    return { commit: true };
  });
  const restarted = await start(f);
  assert.equal(await restarted.get('/orders/1001/invoice'), original);
  assert.deepEqual(await restarted.get('/api/reports/gst-reconciliation'), before);
  assert.equal(before.rows[0].matched, true);
  const snapshot = f.snapshot();
  assert.deepEqual(await restarted.post('/orders', body, 'historical'), placed);
  assert.equal(f.snapshot(), snapshot);
  const figures = invoice.computeInvoiceFigures(f.store.read().orders[0]);
  for (const [field, header] of [['discount', 'discount'], ['lineTax', 'tax'], ['net', 'total']]) {
    assert.equal(sum(figures.rows, field), paisa(figures[header]));
  }
  assert.deepEqual(figures.rows.map(row => [row.name, row.price, row.discount, row.taxable, row.gstPercent]),
    [['Original HSN', 50.05, 2.51, 47.54, 5], ['Original default', 50.05, 2.5, 47.55, 18]]);
});

test('R5 legacy rows honestly identify unavailable historical figures and audit verification', () => {
  const order = {
    id: 4, subtotal: 100, discount: 0, tax: 18, total: 118,
    items: [{ id: 1, name: 'Legacy', price: 100, qty: 1 }]
  };
  const figures = invoice.computeInvoiceFigures(order);
  assert.deepEqual([figures.subtotal, figures.discount, figures.tax, figures.total], [100, 0, 18, 118]);
  assert.deepEqual([figures.rows[0].gstPercent, figures.rows[0].lineTax, figures.rows[0].discount], [null, null, null]);
  assert.match(invoice.render(order), /historical line figures unavailable/i);
  const audit = reports.getGstReconciliation({ orders: [order] });
  assert.equal(audit.rows[0].matched, null);
  assert.equal(audit.unavailableCount, 1);
});

test('R5 malformed or incomplete billing is unavailable without changing recorded header values', () => {
  const order = {
    id: 7, subtotal: 100, discount: 0, tax: 5, total: 105,
    items: [{ id: 1, name: 'Legacy', price: 100, qty: 1 }],
    billing: { version: 1, coupon: null, lines: [{ gross: 100, taxable: 'broken' }] }
  };
  const figures = invoice.computeInvoiceFigures(order);
  assert.deepEqual([figures.tax, figures.total, figures.rows[0].lineTax], [5, 105, null]);
  assert.equal(reports.getGstReconciliation({ orders: [order] }).rows[0].matched, null);
});

test('R5 independently detects corruption while retaining the recorded invoice columns', async t => {
  const f = fixture(t, products.slice(0, 1));
  const app = await start(f);
  assert.equal((await app.post('/orders', { items: [{ id: 1, qty: 1 }] })).status, 201);
  const order = f.store.read().orders[0];
  assert.equal(reports.getGstReconciliation({ orders: [order] }).rows[0].matched, true);
  const staleLine = structuredClone(order);
  assert.ok(staleLine.billing);
  staleLine.billing.lines[0].tax += 1;
  assert.equal(reports.getGstReconciliation({ orders: [staleLine] }).rows[0].matched, false);

  order.tax -= 1;
  order.total -= 1;
  const audit = reports.getGstReconciliation({ orders: [order] });
  assert.deepEqual([audit.rows[0].invoiceTax, audit.rows[0].invoiceTotal, audit.rows[0].delta, audit.mismatchCount],
    [11, 111, 1, 1]);
});
test('B8 large supported price times quantity retains the exact subtotal paisa', () => {
  const items = [{ id: 1, price: 86753073.68, qty: 259563, gstRate: 0 }];
  const totals = pricing.computeTotals(items, '');
  assert.equal(paisa(totals.subtotal), 2251788806360184);
  assert.equal(paisa(totals.lines[0].gross), 2251788806360184);
  assert.equal(paisa(totals.total), 2251788806360184);
});
test('R5 audit detects fractional-paisa corruption in a saved header', async t => {
  const f = fixture(t, products.slice(0, 1));
  const app = await start(f);
  await app.post('/orders', { items: [{ id: 1, qty: 1 }] });
  const order = f.store.read().orders[0];
  order.tax += 0.001;
  order.total += 0.001;
  assert.equal(reports.getGstReconciliation({ orders: [order] }).rows[0].matched, false);
  assert.match(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('R5 malformed oversized historical money is unavailable instead of overflowing GST split', () => {
  const order = { id: 1, subtotal: 100, discount: 0, tax: 1e308, total: 105 };
  const figures = invoice.computeInvoiceFigures(order);
  assert.deepEqual([figures.tax, figures.cgst, figures.sgst, figures.total], [null, null, null, 105]);
  assert.doesNotMatch(invoice.render(order), /Infinity|NaN/);
});

test('R5 a valid legacy string coupon rule is normalized and independently verifiable', async t => {
  const f = fixture(t, products.slice(0, 1));
  fs.appendFileSync(path.join(f.root, 'config.js'), '\nmodule.exports.coupons.WELCOME.value = "5";\n');
  const app = await start(f);
  const result = await app.post('/orders', { items: [{ id: 1, qty: 1 }], coupon: 'WELCOME' });
  assert.equal(result.status, 201);
  assert.equal(result.body.discount, 5);
  assert.equal((await app.get('/api/reports/gst-reconciliation')).rows[0].matched, true);
});

test('B8 mathematically equal fractional gross remainders retain input order', () => {
  const totals = pricing.computeTotals([
    { id: 1, price: 1.005, qty: 1, gstRate: 1 }, { id: 2, price: 4.005, qty: 1, gstRate: 0 }
  ], '');
  assert.deepEqual(totals.lines.map(line => line.gross), [1.01, 4]);
  assert.equal(totals.tax, 1.01);
});
test('R5 legacy audit can verify headers when explicit sale rates and undiscounted inputs suffice', () => {
  const order = { id: 1, subtotal: 100, discount: 0, tax: 12, total: 112,
    items: [{ id: 1, name: 'Recorded rate', hsn: '1006', price: 100, qty: 1, gstRate: '12' }] };
  const audit = reports.getGstReconciliation({ orders: [order] });
  assert.equal(audit.rows[0].matched, true);
  assert.equal(invoice.computeInvoiceFigures(order).rows[0].lineTax, null);
  assert.match(invoice.render(order), /historical line figures unavailable/i);
});
test('B8 percentage discount keeps half-paisa rounding at supported upper prices', () => {
  const total = pricing.computeWithRule([{ price: 22000000000000.1, qty: 1, gstRate: 0 }], {
    type: 'percent', value: 5, minOrder: 0, maxDiscount: null
  });
  assert.equal(paisa(total.discount), 110000000000001);
  assert.equal(sum(total.lines, 'discount'), 110000000000001);
});
test('B7 odd paisa of GST goes to CGST even at the supported upper range', () => {
  const totals = pricing.computeTotals([{ id: 1, price: 11258999068426.03, qty: 1, gstRate: 1 }], '');
  assert.equal(totals.tax, 11258999068426.03);
  assert.deepEqual([totals.cgst, totals.sgst], [5629499534213.02, 5629499534213.01]);
});
test('B7 percent conversion preserves the configured decimal at large taxable values', t => {
  const previous = config.tax.hsnSlabs['1006'];
  t.after(() => { config.tax.hsnSlabs['1006'] = previous; });
  config.tax.hsnSlabs['1006'] = 1.14;
  for (const rateFields of [{ gstRate: 1.14 }, { hsn: '1006' }]) {
    const totals = pricing.computeTotals([{ ...rateFields, price: 10000000000025, qty: 1 }], '');
    assert.equal(totals.lines[0].gstRate, 0.0114);
    assert.equal(totals.tax, 114000000000.29);
  }
});
