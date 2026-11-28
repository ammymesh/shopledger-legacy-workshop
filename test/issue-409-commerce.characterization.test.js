const test = require('node:test');
const assert = require('node:assert/strict');
const store = require('../lib/store');
const orders = require('../routes/orders');
const customers = require('../routes/customers');
const reports = require('../routes/reports');
const products = require('../routes/products');
const config = require('../config');
const pricing = require('../lib/pricing');
const invoice = require('../lib/invoice');

function fixture(t, creditLimit = 1000) {
  let saved = {
    products: [{ id: 1, name: 'Rice', hsn: '1006', price: 100, stock: 10 }],
    customers: [{ id: 1, name: 'Customer', creditLimit, openingBalance: 100 }],
    orders: [], settlements: [], auditLog: [], nextOrderId: 1001, nextSettlementId: 501
  };
  t.mock.method(store, 'read', () => structuredClone(saved));
  t.mock.method(store, 'transact', async mutate => {
    const db = structuredClone(saved);
    const result = await mutate(db);
    if (result.commit) saved = structuredClone(db);
    return result;
  });
  return () => saved;
}

async function request(router, method, path, body, params = {}, headers = {}) {
  const route = router.stack.find(({ route }) => route?.path === path && route.methods[method]);
  assert.ok(route, method + ' ' + path);
  const response = {
    code: 200,
    status(code) { this.code = code; return this; },
    json(data) { this.body = data; }
  };
  await route.route.stack[0].handle({ body, params, headers, query: {} }, response, error => { throw error; });
  return response;
}

function checkout(overrides = {}, headers = {}) {
  return request(orders, 'post', '/orders', {
    customerId: 1, paymentMode: 'khata', items: [{ id: 1, qty: 1 }], ...overrides
  }, {}, headers);
}

async function preview(qty) {
  return (await request(reports, 'post', '/pricing/preview', { items: [{ id: 1, qty }] })).body.totals;
}

function settle(amount, headers = {}) {
  return request(customers, 'post', '/customers/:id/settle', { amount }, { id: '1' }, headers);
}

test('B1 matching keyed checkouts return the same order and commit once', async (t) => {
  const db = fixture(t);
  const headers = { 'idempotency-key': 'test-checkout' };
  const first = await checkout({}, headers);
  const second = await checkout({}, headers);
  assert.equal(first.code, 201);
  assert.deepEqual(second.body, first.body);
  assert.equal(second.code, first.code);
  assert.deepEqual(db().orders.map(order => order.id), [1001]);
  assert.equal(db().customers[0].totalBilled, 105);
  assert.equal(db().products[0].stock, 9);
  assert.deepEqual(db().auditLog.map(entry => entry.action), ['ORDER_CREATED']);
});

test('B3 preview and checkout reject invalid quantities consistently', async (t) => {
  const db = fixture(t);
  const before = structuredClone(db());
  for (const qty of [0, 2.5, '2bad', 'bad']) {
    const body = { items: [{ id: 1, qty }] };
    const priced = await request(reports, 'post', '/pricing/preview', body);
    const result = await checkout(body);
    assert.equal(result.code, 400, String(qty));
    assert.equal(priced.code, 400, String(qty));
    assert.deepEqual(result.body, priced.body);
  }
  assert.deepEqual(db(), before);
});

test('B4 checkout rejects an initially cancelled order without mutation', async (t) => {
  const db = fixture(t);
  const before = structuredClone(db());
  const result = await checkout({ status: 'cancelled' });
  assert.equal(result.code, 400);
  assert.deepEqual(db(), before);
});

test('B5 numeric and string zero are displayed and enforced as zero', async (t) => {
  const db = fixture(t, 0);
  for (const limit of [0, '0']) {
    db().customers[0].creditLimit = limit;
    const before = structuredClone(db());
    const listed = await request(customers, 'get', '/customers');
    assert.equal(listed.body.customers[0].creditLimit, 0);
    assert.equal((await checkout()).code, 409);
    assert.deepEqual(db(), before);
  }
});

test('B6 sub-paisa payments reject without a receipt, ledger credit or audit', async (t) => {
  const db = fixture(t);
  const before = structuredClone(db());
  assert.equal((await settle('0.004')).code, 400);
  assert.deepEqual(db(), before);
});

test('R1 matching keyed settlements replay one receipt, credit and audit', async (t) => {
  const db = fixture(t);
  const headers = { 'idempotency-key': 'test-payment' };
  const first = await settle('10.25', headers);
  const retry = await settle('10.25', headers);
  assert.equal(first.code, 201);
  assert.equal(retry.code, first.code);
  assert.deepEqual(retry.body, first.body);
  assert.deepEqual(db().settlements.map(({ id, amount }) => [id, amount]), [[501, 10.25]]);
  assert.equal(db().customers[0].totalSettled, 10.25);
  assert.equal(db().customers[0].balance, 89.75);
  assert.deepEqual(db().auditLog.map(entry => entry.action), ['KHATA_SETTLEMENT']);
});

test('B7 authoritative catalog GST override is used and saved at checkout', async (t) => {
  const db = fixture(t);
  db().products[0].gstRate = 12;
  assert.equal((await request(products, 'get', '/products')).body[0].gstPercent, 12);
  assert.equal((await preview(1)).lines[0].gstPercent, 12);
  const result = await checkout();
  assert.equal(result.code, 201);
  assert.equal(result.body.items[0].gstRate, 0.12);
  assert.equal(result.body.tax, 12);
});

test('B8 rounded line discounts add up to the order discount', () => {
  const totals = pricing.computeTotals([{ price: 10.1, qty: 1 }, { price: 10.1, qty: 1 }], 'WELCOME');
  assert.equal(totals.discount, 1.01);
  assert.deepEqual(totals.lines.map(line => line.discount), [0.51, 0.50]);
});

test('R5 changes to live GST and coupon rules preserve historical invoice rows and headers', async (t) => {
  fixture(t);
  const result = await checkout({ coupon: 'WELCOME' });
  assert.equal(result.code, 201);
  const order = result.body;
  const { rows: before, ...header } = invoice.computeInvoiceFigures(order);
  const oldRate = config.tax.hsnSlabs['1006'];
  t.after(() => { config.tax.hsnSlabs['1006'] = oldRate; });
  config.tax.hsnSlabs['1006'] = 12;
  const { rows: afterGst, ...gstHeader } = invoice.computeInvoiceFigures(order);
  assert.equal(before[0].lineTax, 4.75);
  assert.deepEqual(afterGst, before);
  assert.deepEqual(gstHeader, header);

  const oldDiscount = config.coupons.WELCOME.value;
  t.after(() => { config.coupons.WELCOME.value = oldDiscount; });
  config.coupons.WELCOME.value = 10;
  const { rows: afterCoupon, ...couponHeader } = invoice.computeInvoiceFigures(order);
  assert.deepEqual(afterCoupon, before);
  assert.deepEqual(couponHeader, header);
});

test('R2 pending checkout deducts stock and charges Khata, and dispatch preserves both', async (t) => {
  const db = fixture(t);
  const result = await checkout({ status: 'pending' });
  assert.equal(result.code, 201);
  assert.equal(db().orders[0].status, 'pending');
  assert.equal(db().products[0].stock, 9);
  assert.equal(db().customers[0].totalBilled, 105);
  const dispatched = await request(orders, 'post', '/orders/:id/dispatch', {}, { id: '1001' });
  assert.equal(dispatched.code, 200);
  assert.equal(dispatched.body.dispatched, true);
  assert.equal(db().orders[0].status, 'completed');
  assert.equal(db().products[0].stock, 9);
  assert.equal(db().customers[0].totalBilled, 105);
  assert.deepEqual(db().auditLog.map(entry => entry.action), ['ORDER_DISPATCHED', 'ORDER_CREATED']);
});
