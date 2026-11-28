const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function disposableStore(t) {
  // Load a copy so the store's own __dirname resolves only to disposable data.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shopledger-cp3-'));
  const lib = path.join(root, 'lib');
  const data = path.join(root, 'data');
  const modulePath = path.join(lib, 'store.js');
  t.after(() => {
    delete require.cache[modulePath];
    fs.unlinkSync(path.join(data, 'db.json'));
    fs.unlinkSync(modulePath);
    fs.rmdirSync(data);
    fs.rmdirSync(lib);
    fs.rmdirSync(root);
  });
  fs.mkdirSync(lib);
  fs.mkdirSync(data);
  fs.copyFileSync(path.join(__dirname, '../lib/store.js'), modulePath);
  fs.writeFileSync(path.join(data, 'db.json'), '{}');
  return require(modulePath);
}

test('R6: JSON store supplies defaults and persists a synthetic snapshot', async (t) => {
  const store = disposableStore(t);
  const db = store.read();
  assert.deepEqual(db, {
    products: [], orders: [], customers: [], settlements: [], auditLog: [],
    nextOrderId: 1001, nextSettlementId: 501
  });
  const product = { id: 1, name: 'Rice', stock: 10 };
  await store.transact(snapshot => {
    snapshot.products.push(product);
    return { commit: true };
  });
  db.products.push(product);
  assert.deepEqual(store.read(), db);
});

test('R6 subsequent transactions preserve earlier committed updates', async (t) => {
  const store = disposableStore(t);
  const product = { id: 1, name: 'Rice', stock: 10 };
  const customer = { id: 1, name: 'Customer' };
  await store.transact(db => {
    db.products.push(product);
    return { commit: true };
  });
  assert.deepEqual(store.read().products, [product]);
  await store.transact(db => {
    db.customers.push(customer);
    return { commit: true };
  });
  const final = store.read();
  assert.deepEqual(final.customers, [customer]);
  assert.deepEqual(final.products, [product]);
});
