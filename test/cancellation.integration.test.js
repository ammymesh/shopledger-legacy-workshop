const assert = require('node:assert/strict');
const test = require('node:test');
const inventory = require('../lib/inventory');
const invoice = require('../lib/invoice');
const orders = require('../lib/orders');

function fixture(paymentMode = 'khata') {
  return {
    orders: [{
      id: 1001, status: 'completed', paymentMode, customerId: 7, total: 100,
      items: [{ id: 5, qty: 2 }, { id: 6, qty: 3 }, { id: '05', qty: 1 }]
    }],
    products: [
      { id: 5, stock: 7, reserved: 4 },
      { id: 6, stock: 3, reserved: 1 },
      { id: 8, stock: 9, reserved: 6 }
    ],
    customers: [{ id: 7, openingBalance: 10, totalBilled: 150, totalSettled: 20, balance: 140 }],
    settlements: [{ id: 501, customerId: 7, amount: 20 }],
    nextOrderId: 1002,
    nextSettlementId: 502,
    auditLog: [{ action: 'ORDER_CREATED' }]
  };
}

for (const mode of ['cash', 'khata']) {
  test(mode + ' cancellation restores every physical line once without releasing wholesale reservations', () => {
    const db = fixture(mode);
    const before = structuredClone(db);

    assert.equal(orders.cancel(db, 1001).ok, true);
    assert.deepEqual(db.products, [
      { ...before.products[0], stock: 10 },
      { ...before.products[1], stock: 6 },
      before.products[2]
    ]);
    const expectedCustomer = mode === 'khata'
      ? { ...before.customers[0], totalBilled: 50, balance: 40 }
      : before.customers[0];
    assert.deepEqual(db.customers, [expectedCustomer]);
    assert.equal(db.orders[0].status, 'cancelled');

    const cancelled = structuredClone(db);
    assert.match(orders.cancel(db, 1001).error, /already cancelled/);
    assert.deepEqual(db, cancelled);
  });
}

test('historical cancellation skips a deleted catalog product and restores the remaining lines', () => {
  const db = fixture('cash');
  db.orders[0].items.splice(1, 0, { id: 99, qty: 1 });

  assert.equal(orders.cancel(db, 1001).ok, true);
  assert.deepEqual(db.products.map(({ stock }) => stock), [10, 6, 9]);
  assert.deepEqual(db.products.map(({ reserved }) => reserved), [4, 1, 6]);
});

test('invalid quantity after a valid historical line leaves the entire state intact', () => {
  const db = fixture();
  db.orders[0].items[1].qty = 'malformed';
  const before = structuredClone(db);

  assert.match(orders.cancel(db, 1001).error, /Invalid saved quantity/);
  assert.deepEqual(db, before);
});

test('a failed inventory release cannot expose a staged stock change or reverse the debit', t => {
  const db = fixture();
  const before = structuredClone(db);
  const failure = { ok: false, error: 'Synthetic inventory failure' };
  t.mock.method(inventory, 'release', products => {
    products[0].stock += 2;
    return failure;
  });

  assert.deepEqual(orders.cancel(db, 1001), failure);
  assert.deepEqual(db, before);
});

test('a failed Khata reversal discards staged stock restoration and leaves the entire state intact', () => {
  const db = fixture();
  db.orders[0].total = 'malformed';
  const before = structuredClone(db);

  assert.match(orders.cancel(db, 1001).error, /invalid Khata balance or total/);
  assert.deepEqual(db, before);
});

test('cancellation retains order history and the recorded invoice and GST figures', () => {
  const db = fixture('cash');
  const order = db.orders[0];
  Object.assign(order, {
    date: '31/01/2026',
    coupon: 'SAVE10',
    subtotal: 600,
    discount: 60,
    tax: 74.7,
    total: 614.7,
    items: [
      { id: 5, name: 'Rice', hsn: '1006', price: 100, qty: 1 },
      { id: 6, name: 'Ghee', hsn: '0405', price: 200, qty: 1 },
      { id: 8, name: 'Tea', hsn: '0902', price: 300, qty: 1 }
    ]
  });
  db.orders.push({ id: 1000, date: '01/01/2026' }, { id: 999, date: '31/12/2025' });
  const recorded = structuredClone(order);
  const figures = invoice.computeInvoiceFigures(recorded);

  assert.equal(orders.cancel(db, 1001).ok, true);
  const january = orders.list(db, { from: '2026-01-01', to: '2026-01-31' });
  assert.deepEqual(january.map(({ id }) => id), [1001, 1000]);
  const { status, cancelledAt, cancelReason, ...retained } = january[0];
  assert.equal(status, 'cancelled');
  assert.ok(cancelledAt);
  assert.ok(cancelReason);
  const { status: priorStatus, ...expected } = recorded;
  assert.equal(priorStatus, 'completed');
  assert.deepEqual(retained, expected);
  assert.deepEqual(invoice.computeInvoiceFigures(january[0]), figures);
});
