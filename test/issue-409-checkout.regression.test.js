const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const workspace = path.join(__dirname, '..');
const order = { items: [{ id: 1, qty: 1 }], paymentMode: 'khata', customerId: 1 };

function fixture(t, stock = 10) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shopledger-a-test-'));
  const closeWorkers = [];
  t.after(async () => {
    await Promise.all(closeWorkers.map(close => close()));
    assert.equal(path.dirname(root), os.tmpdir());
    assert.match(path.basename(root), /^shopledger-a-test-/);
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
    root, closeWorkers, snapshot: () => fs.readFileSync(file, 'utf8'),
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
      body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(6000)
    });
    const text = await response.text();
    return { status: response.status, body: response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text };
  }
  return { post, close, message, release: () => child.send('publish') };
}

function committedOnce(f) {
  const db = f.store.read();
  assert.equal(db.orders.length, 1);
  assert.equal(db.nextOrderId, 1002);
  assert.equal(db.products[0].stock, 9);
  assert.equal(db.customers[0].totalBilled, 105);
  assert.equal(db.customers[0].balance, 205);
  assert.deepEqual(db.auditLog.map(entry => entry.action), ['ORDER_CREATED']);
}

test('B1 matching retries and reordered object keys replay one commit even after stock and balance change', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  const key = '__proto__';
  const first = await app.post('/orders', order, key);
  assert.equal(first.status, 201);
  committedOnce(f);
  assert.deepEqual(await app.post('/orders', {
    customerId: 1, paymentMode: 'khata', items: [{ qty: 1, id: 1 }]
  }, key), first);
  committedOnce(f);

  await f.store.transact(db => {
    db.products[0].stock = 0;
    db.customers[0].totalBilled = 9000;
    db.orders[0].status = 'cancelled';
    return { commit: true };
  });
  const changed = f.snapshot();
  assert.deepEqual(await app.post('/orders', order, key), first);
  assert.equal(f.snapshot(), changed);
});

test('B1 conflicting payload returns 409 and a distinct key permits an identical purchase', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  const first = await app.post('/orders', order, 'purchase-1');
  const before = f.snapshot();
  const conflict = await app.post('/orders', { ...order, items: [{ id: 1, qty: 2 }] }, 'purchase-1');
  assert.equal(conflict.status, 409);
  assert.equal(f.snapshot(), before);
  const second = await app.post('/orders', order, 'purchase-2');
  assert.equal(second.status, 201);
  assert.notEqual(second.body.id, first.body.id);
  assert.equal(f.store.read().orders.length, 2);
});

test('B1 independent processes concurrently retry the same checkout key', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const first = await start(t, f, 'gate');
  const second = await start(t, f);
  const a = first.post('/orders', order, 'shared-attempt');
  a.catch(() => {});
  await first.message('entered');
  const b = second.post('/orders', order, 'shared-attempt');
  b.catch(() => {});
  await second.message('attempted');
  first.release();
  const [one, two] = await Promise.all([a, b]);
  assert.equal(one.status, 201);
  assert.deepEqual(two, one);
  committedOnce(f);
});

test('B1 lost HTTP response after commit replays on restart from the reopened datastore', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const app = await start(t, f);
  await assert.rejects(app.post('/orders', order, 'lost-response', { 'x-test-drop-response': '1' }), /fetch failed/);
  committedOnce(f);
  const saved = f.snapshot();
  await app.close();
  const restarted = await start(t, f);
  const retry = await restarted.post('/orders', order, 'lost-response');
  assert.equal(retry.status, 201);
  assert.equal(retry.body.id, 1001);
  assert.equal(f.snapshot(), saved);
});

test('B1 failed publication and failed validation leave no order or successful replay', async t => {
  const f = fixture(t);
  const app = await start(t, f, 'break');
  const before = f.snapshot();
  assert.equal((await app.post('/orders', order, 'publish-failure')).status, 500);
  assert.equal(f.snapshot(), before);
  assert.equal((await app.post('/orders', { ...order, coupon: 'INVALID' }, 'validation-failure')).status, 400);
  assert.equal(f.snapshot(), before);
  const first = await app.post('/orders', order, 'publish-failure');
  const second = await app.post('/orders', order, 'validation-failure');
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.notEqual(first.body.id, second.body.id);
});

test('B1 malformed and oversized keys are rejected while keyless clients may repeat purchases', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  const before = f.snapshot();
  for (const key of ['', 'bad key', 'k'.repeat(129), 'a, b']) {
    assert.equal((await app.post('/orders', order, key)).status, 400, key);
    assert.equal(f.snapshot(), before);
  }
  for (let i = 0; i < 2; i++) assert.equal((await app.post('/orders', order)).status, 201);
  assert.equal(f.store.read().orders.length, 2);
});

test('B1 keyed payloads that exceed the supported nesting depth fail without mutation', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  const before = f.snapshot();
  let extra = 'end';
  for (let i = 0; i < 40; i++) extra = [extra];
  assert.equal((await app.post('/orders', { ...order, extra }, 'deep-body')).status, 400);
  assert.equal(f.snapshot(), before);
});

test('B3 rejects the same invalid quantities in preview and checkout without publication', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  const before = f.snapshot();
  const outcomes = [];
  for (const qty of [0, -1, 2.5, '', '  ', '2bad', 'bad', null, true, false, '1e0', '+1', '1.0', Number.MAX_SAFE_INTEGER + 1]) {
    const body = { ...order, items: [{ id: 1, qty }] };
    const preview = await app.post('/pricing/preview', body);
    const checkout = await app.post('/orders', body);
    outcomes.push([qty, preview.status, checkout.status, preview.body.error === checkout.body.error]);
  }
  const nonfinite = '{"items":[{"id":1,"qty":1e309}]}';
  for (const route of ['/pricing/preview', '/orders']) {
    assert.equal((await app.post(route, nonfinite)).status, 400, route);
  }
  assert.deepEqual(outcomes.filter(([, preview, checkout, same]) => preview !== 400 || checkout !== 400 || !same), []);
  assert.equal(f.snapshot(), before);
});

test('B3 rejects duplicate resolved IDs whose quantity total exceeds MAX_SAFE_INTEGER', async t => {
  const f = fixture(t, Number.MAX_SAFE_INTEGER);
  const app = await start(t, f);
  const before = f.snapshot();
  const body = { items: [{ id: 1, qty: Number.MAX_SAFE_INTEGER }, { id: '01', qty: 1 }] };
  for (const route of ['/pricing/preview', '/orders']) {
    assert.equal((await app.post(route, body)).status, 400, route);
  }
  assert.equal(f.snapshot(), before);
});

test('B3 valid positive quantities price consistently and exact sellable stock remains purchasable', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  const before = f.snapshot();
  const body = { items: [{ id: 1, qty: 2 }, { id: '01', qty: ' 006 ' }] };
  const preview = await app.post('/pricing/preview', body);
  assert.equal(preview.status, 200);
  assert.equal(preview.body.totals.subtotal, 800);
  const tooMany = { items: [{ id: 1, qty: 9 }] };
  assert.equal((await app.post('/orders', tooMany)).status, 409);

  assert.equal(f.snapshot(), before);
  const checkout = await app.post('/orders', body);
  assert.equal(checkout.status, 201);
  assert.equal(checkout.body.total, preview.body.totals.total);
  assert.deepEqual(checkout.body.items.map(item => item.qty), [2, 6]);
  assert.equal(f.store.read().products[0].stock, 2);
  assert.equal(f.store.read().products[0].reserved, 2);
});

test('B4 allows pending and completed and defaults an omitted status', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  for (const status of ['completed', 'pending', undefined]) {
    const response = await app.post('/orders', { ...order, status });
    assert.equal(response.status, 201);
    assert.equal(response.body.status, status || 'completed');
  }
  const db = f.store.read();
  assert.equal(db.products[0].stock, 7);
  assert.equal(db.customers[0].totalBilled, 315);
});

test('B4 rejects invalid initial statuses with no writes or counter changes', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  const before = f.snapshot();
  const statuses = [];
  for (const status of ['cancelled', 'unknown', null, '', true, [], {}]) {
    statuses.push((await app.post('/orders', { ...order, status })).status);
  }
  assert.deepEqual(statuses, Array(7).fill(400));
  assert.equal(f.snapshot(), before);
});
test('B3 preview still quotes a valid quantity when checkout would reject current stock', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  const before = f.snapshot();
  const body = { items: [{ id: 1, qty: 9 }] };
  const preview = await app.post('/pricing/preview', body);
  assert.equal(preview.status, 200);
  assert.equal(preview.body.totals.subtotal, 900);
  assert.equal((await app.post('/orders', body)).status, 409);
  assert.equal(f.snapshot(), before);
});

test('B3 wire rejects invalid raw quantities on both endpoints without publishing', async t => {
  const f = fixture(t, 50);
  const app = await start(t, f);
  const before = f.snapshot();
  const wire = items => '{"paymentMode":"khata","customerId":1,"items":' + items + '}';
  const single = qty => wire('[{"id":1,"qty":' + qty + '}]');
  const cases = [
    ...['1.00000000000000001', '1.99999999999999999', '100000000000000001e-17',
      '1e-99999', '9007199254740992', '1e99999', '0', '-1', '"1.0"', '"1e0"', '"+1"']
      .map(qty => [qty, single(qty)]),
    ['duplicate qty', wire('[{"id":1,"qty":0,"q\\u0074y":1}]')],
    ['invalid second item', wire('[{"id":1,"qty":1},{"id":1,"qty":2.00000000000000001}]')],
    ['duplicate items', '{"items":null,"it\\u0065ms":[{"id":1,"qty":1}]}'],
    ['malformed JSON', '{"items":[{"id":1,"qty":1,}]}'],
    ['aggregate overflow', wire('[{"id":1,"qty":9007199254740991},{"id":"01","qty":1}]')],
    ['oversized positive exponent', single('1e' + '9'.repeat(30000))],
    ['oversized body', single('1e' + '9'.repeat(110000)), 413]
  ];
  const actual = [];
  for (const [label, body, expected = 400] of cases) {
    for (const route of ['/pricing/preview', '/orders']) {
      const requestBefore = f.snapshot();
      const result = await app.post(route, body, 'wire-invalid-' + actual.length);
      actual.push({ label, route, status: result.status, expected, unchangedBytes: f.snapshot() === requestBefore });
    }
  }
  assert.deepEqual(actual.filter(row => row.status !== row.expected || !row.unchangedBytes), []);
  assert.equal(f.snapshot(), before);
});

test('B3 wire accepts exact integer spellings and preserves stock and replay contracts', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  const before = f.snapshot();
  const priced = '{"items":[{"id":1,"qty":9.00e0}]}';
  assert.equal((await app.post('/pricing/preview', priced)).status, 200);
  assert.equal((await app.post('/orders', priced)).status, 409);
  assert.equal(f.snapshot(), before);

  const previewBody = '{"items":[null,{"id":1,"qty":2}]}';
  assert.equal((await app.post('/pricing/preview', previewBody)).status, 400);
  const body = '{"metadata":{"items":[{"qty":1.00000000000000001}]},"items":[{"id":1,"note":"\\"qty\\":0","q\\u0074y":2.000},{"id":"01","qty":2e0},{"id":1,"qty":2},{"id":1,"qty":" 002 "}]}';
  const equivalent = body.replace('2.000}', '2}').replace('2e0}', '2}');
  const key = 'wire-exact-stock';
  const preview = await app.post('/pricing/preview', body);
  assert.equal(preview.status, 200);
  const saved = await app.post('/orders', body, key);
  assert.equal(saved.status, 201);
  assert.equal(saved.body.total, preview.body.totals.total);
  assert.deepEqual(saved.body.items.map(item => item.qty), [2, 2, 2, 2]);
  assert.equal(f.store.read().products[0].stock, 2);
  assert.equal(f.store.read().products[0].reserved, 2);
  const committed = f.snapshot();
  assert.deepEqual(await app.post('/orders', equivalent, key), saved);
  const rounded = await app.post('/orders', body.replace('2.000}', '2.00000000000000001}'), key);
  assert.equal(rounded.status, 400);
  assert.equal(f.snapshot(), committed);
});

test('B3 wire preserves charset, routing and content-type behavior', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  const before = f.snapshot();
  const raw = '{"items":[{"id":1,"qty":1.00000000000000001}]}';
  for (const route of ['/PRICING/PREVIEW/', '/ORDERS/']) {
    assert.equal((await app.post(route, raw)).status, 400);
    const utf16 = await app.post(route, Buffer.from(raw, 'utf16le'), undefined,
      { 'Content-Type': 'application/json; charset=utf-16le' });
    assert.equal(utf16.status, 400);
  }
  assert.equal((await app.post('/pricing/preview', raw, undefined, { 'Content-Type': 'text/plain' })).status, 200);
  assert.equal((await app.post('/orders', raw, undefined, { 'Content-Type': 'text/plain' })).status, 400);
  assert.equal(f.snapshot(), before);
});
