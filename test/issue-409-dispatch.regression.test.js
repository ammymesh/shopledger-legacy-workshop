const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const workspace = path.join(__dirname, '..');
const invoice = require('../lib/invoice');
const pathFor = (id, action) => '/orders/' + id + '/' + action;

function fixture(t, stock = 10) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shopledger-e-test-'));
  const closeWorkers = [];
  t.after(async () => {
    await Promise.all(closeWorkers.map(close => close()));
    assert.equal(path.dirname(root), os.tmpdir());
    assert.match(path.basename(root), /^shopledger-e-test-/);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const file of ['server.js', 'config.js', 'routes', 'lib']) {
    fs.cpSync(path.join(workspace, file), path.join(root, file), { recursive: true });
  }
  const data = path.join(root, 'data');
  fs.mkdirSync(data);
  const file = path.join(data, 'db.json');
  fs.writeFileSync(file, JSON.stringify({
    products: [{ id: 1, name: 'Rice', hsn: '1006', price: 100, stock, reserved: 2 }],
    customers: [{ id: 1, name: 'Synthetic customer', creditLimit: 5000, openingBalance: 100 }]
  }));
  return {
    root, file, closeWorkers, snapshot: () => fs.readFileSync(file, 'utf8'),
    store: require(path.join(root, 'lib', 'store.js'))
  };
}

const workerCode = String.raw`
  const http = require('node:http');
  const fs = require('node:fs');
  const store = require('./lib/store');
  const app = require('./server');
  const rename = fs.renameSync;
  let breakPublish = process.env.A_TEST_MODE === 'break';
  fs.renameSync = (from, to) => {
    if (breakPublish && to.endsWith('db.json')) {
      breakPublish = false;
      throw new Error('controlled publication failure');
    }
    return rename(from, to);
  };
  const transact = store.transact;
  let gate = process.env.A_TEST_MODE === 'gate';
  store.transact = callback => {
    const result = transact(async db => {
      if (gate) {
        gate = false;
        await new Promise(resolve => {
          process.once('message', resolve);
          process.send({ type: 'entered' });
        });
      }
      return callback(db);
    });
    process.send({ type: 'attempted' });
    return result;
  };
  const server = http.createServer((req, res) => {
    if (req.headers['x-test-drop-response']) res.end = () => req.socket.destroy();
    app(req, res);
  });
  server.listen(0, '127.0.0.1', () => process.send({ type: 'ready', port: server.address().port }));
  process.on('message', msg => { if (msg === 'close') server.close(() => process.disconnect()); });
  process.on('disconnect', () => server.close());
`;

async function start(t, fixture, mode = '') {
  const child = spawn(process.execPath, ['-e', workerCode], {
    cwd: fixture.root,
    env: { ...process.env, NODE_ENV: 'test', NODE_PATH: path.join(workspace, 'node_modules'), A_TEST_MODE: mode },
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
  return { post, get, close, message, release: () => child.send('publish') };
}

async function pending(t, f, mode = 'khata') {
  const app = await start(t, f);
  const body = { status: 'pending', items: [{ id: 1, qty: 1 }], paymentMode: mode,
    customerId: mode === 'khata' ? 1 : null, coupon: 'WELCOME' };
  const created = await app.post('/orders', body, 'pending-checkout');
  assert.equal(created.status, 201);
  return { app, created, body, id: created.body.id };
}

function assertOnlyDispatch(before, after) {
  const [original] = before.orders;
  const [current] = after.orders;
  assert.deepEqual(current, { ...original, status: 'completed' });
  assert.deepEqual(invoice.computeInvoiceFigures(current), invoice.computeInvoiceFigures(original));
  const [dispatch, ...previousAudit] = after.auditLog;
  assert.equal(dispatch.action, 'ORDER_DISPATCHED');
  assert.equal(dispatch.details, 'Order #' + original.id + ' dispatched');
  assert.deepEqual({ ...after, orders: before.orders, auditLog: previousAudit }, before);
}

for (const mode of ['cash', 'khata']) {
  test('R2 pending ' + mode + ' dispatch preserves the sale and changes status-dependent views', async t => {
    const f = fixture(t);
    const { app, created, body, id } = await pending(t, f, mode);
    const before = f.store.read();
    assert.equal(before.products[0].stock, 9);
    assert.equal(before.products[0].reserved, 2);
    if (mode === 'khata') {
      assert.equal(before.customers[0].totalBilled, created.body.total);
      assert.equal(before.customers[0].balance, 100 + created.body.total);
    }
    const dashboard = (await app.get('/api/reports/dashboard')).summary;
    const gst = await app.get('/api/reports/gst-reconciliation');
    const printed = await app.get('/orders/' + id + '/invoice');
    assert.match(printed, /Status: PENDING/);
    assert.equal((await app.get('/api/orders?status=pending&search=' + id)).length, 1);

    const response = await app.post(pathFor(id, 'dispatch'), {});
    assert.equal(response.status, 200);
    assert.equal(response.body.dispatched, true);
    const afterBytes = f.snapshot();
    delete require.cache[path.join(f.root, 'lib', 'store.js')];
    const reopened = require(path.join(f.root, 'lib', 'store.js')).read();
    assertOnlyDispatch(before, reopened);
    assert.deepEqual(response.body.order, reopened.orders[0]);

    assert.equal((await app.get('/api/orders?status=pending&search=' + id)).length, 0);
    assert.deepEqual(await app.get('/api/orders?status=completed&search=' + id), reopened.orders);
    assert.deepEqual((await app.get('/api/reports/dashboard')).summary, { ...dashboard, pendingCount: 0 });
    assert.deepEqual(await app.get('/api/reports/gst-reconciliation'), gst);
    assert.equal(await app.get('/orders/' + id + '/invoice'), printed.replace('Status: PENDING', 'Status: COMPLETED'));
    assert.deepEqual(await app.post('/orders', body, 'pending-checkout'), created);
    assert.equal(f.snapshot(), afterBytes);
    t.diagnostic(JSON.stringify({ mode, stock: [before.products[0].stock, reopened.products[0].stock],
      reserved: [before.products[0].reserved, reopened.products[0].reserved],
      billed: [before.customers[0].totalBilled, reopened.customers[0].totalBilled],
      balance: [before.customers[0].balance, reopened.customers[0].balance] }));
  });
}

test('R2 missing, cancelled, nonstandard and completed statuses leave bytes and audit unchanged', async t => {
  const f = fixture(t);
  const { app, id } = await pending(t, f);
  assert.equal((await app.post(pathFor(id, 'cancel'), {})).status, 200);
  const completed = await app.post('/orders', { items: [{ id: 1, qty: 1 }] });
  assert.equal(completed.status, 201);
  await f.store.transact(db => {
    db.orders.push({ id: 777, status: 'legacy-unexpected' });
    return { commit: true };
  });
  const before = f.snapshot();
  const missing = await app.post(pathFor(999, 'dispatch'), {});
  assert.deepEqual(missing, { status: 404, body: { error: 'Order not found' } });
  for (const invalidId of [id, 777]) {
    const rejected = await app.post(pathFor(invalidId, 'dispatch'), {});
    assert.equal(rejected.status, 409);
    assert.equal(typeof rejected.body.error, 'string');
  }
  for (let i = 0; i < 2; i++) {
    const repeated = await app.post(pathFor(completed.body.id, 'dispatch'), {});
    assert.deepEqual(repeated, { status: 200, body: { order: completed.body, dispatched: false } });
  }
  assert.equal(f.snapshot(), before);
});

async function race(t, firstAction, secondAction) {
  const f = fixture(t);
  const { app, id } = await pending(t, f);
  assert.deepEqual(await app.post(pathFor(999, 'dispatch'), {}), { status: 404, body: { error: 'Order not found' } });
  const before = f.store.read();
  const first = await start(t, f, 'gate');
  const second = await start(t, f);
  const a = first.post(pathFor(id, firstAction), {});
  a.catch(() => {});
  await first.message('entered');
  const b = second.post(pathFor(id, secondAction), {});
  b.catch(() => {});
  await second.message('attempted');
  first.release();
  return { f, before, responses: await Promise.all([a, b]) };
}

test('R2 two processes dispatch the same pending order exactly once', { timeout: 30000 }, async t => {
  const { f, before, responses } = await race(t, 'dispatch', 'dispatch');
  assert.deepEqual(responses.map(response => [response.status, response.body.dispatched]), [[200, true], [200, false]]);
  assert.deepEqual(responses[0].body.order, responses[1].body.order);
  assertOnlyDispatch(before, f.store.read());
});

test('R2 cancellation first blocks concurrent dispatch and restores stock and Khata once', { timeout: 30000 }, async t => {
  const { f, before, responses } = await race(t, 'cancel', 'dispatch');
  assert.deepEqual(responses.map(response => response.status), [200, 409]);
  const db = f.store.read();
  assert.equal(db.orders[0].status, 'cancelled');
  assert.equal(db.products[0].stock, before.products[0].stock + 1);
  assert.equal(db.products[0].reserved, before.products[0].reserved);
  assert.equal(db.customers[0].totalBilled, 0);
  assert.equal(db.customers[0].balance, 100);
  assert.deepEqual(db.auditLog.map(entry => entry.action), ['ORDER_CANCELLED', 'ORDER_CREATED']);
});

test('R2 dispatch first preserves existing ability to cancel completed orders once', { timeout: 30000 }, async t => {
  const { f, before, responses } = await race(t, 'dispatch', 'cancel');
  assert.deepEqual(responses.map(response => response.status), [200, 200]);
  assert.deepEqual(responses[0].body.order, { ...before.orders[0], status: 'completed' });
  assert.equal(responses[1].body.status, 'cancelled');
  const db = f.store.read();
  assert.equal(db.orders[0].status, 'cancelled');
  assert.equal(db.products[0].stock, before.products[0].stock + 1);
  assert.equal(db.products[0].reserved, before.products[0].reserved);
  assert.equal(db.customers[0].totalBilled, 0);
  assert.equal(db.customers[0].balance, 100);
  assert.deepEqual(db.auditLog.map(entry => entry.action), ['ORDER_CANCELLED', 'ORDER_DISPATCHED', 'ORDER_CREATED']);
});

test('R2 publication failure and lock contention preserve pending state and allow a later dispatch', async t => {
  const f = fixture(t);
  const { id } = await pending(t, f);
  const before = f.snapshot();
  const app = await start(t, f, 'break');
  assert.equal((await app.post(pathFor(id, 'dispatch'), {})).status, 500);
  assert.equal(f.snapshot(), before);
  const lock = f.file + '.lock';
  fs.writeFileSync(lock, 'controlled contention');
  try {
    assert.equal((await app.post(pathFor(id, 'dispatch'), {})).status, 503);
    assert.equal(f.snapshot(), before);
  } finally {
    fs.unlinkSync(lock);
  }
  assert.equal((await app.post(pathFor(id, 'dispatch'), {})).body.dispatched, true);
  assertOnlyDispatch(JSON.parse(before), f.store.read());
});

test('R2 a response lost after publication can be retried after restart without a second audit', async t => {
  const f = fixture(t);
  const { app, id } = await pending(t, f);
  const before = f.store.read();
  await assert.rejects(app.post(pathFor(id, 'dispatch'), {}, undefined, { 'x-test-drop-response': '1' }), /fetch failed/);
  assertOnlyDispatch(before, f.store.read());
  const committed = f.snapshot();
  await app.close();
  const restarted = await start(t, f);
  const result = await restarted.post(pathFor(id, 'dispatch'), {});
  assert.equal(result.status, 200);
  assert.equal(result.body.dispatched, false);
  assert.equal(f.snapshot(), committed);
});
