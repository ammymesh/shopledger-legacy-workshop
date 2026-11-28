const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const workspace = path.join(__dirname, '..');
const order = { items: [{ id: 1, qty: 1 }], paymentMode: 'khata', customerId: 1 };

function fixture(t, creditLimit) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shopledger-c-test-'));
  const closeWorkers = [];
  t.after(async () => {
    await Promise.all(closeWorkers.map(close => close()));
    assert.equal(path.dirname(root), os.tmpdir());
    assert.match(path.basename(root), /^shopledger-c-test-/);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const file of ['server.js', 'config.js', 'routes', 'lib']) {
    fs.cpSync(path.join(workspace, file), path.join(root, file), { recursive: true });
  }
  const data = path.join(root, 'data');
  fs.mkdirSync(data);
  const file = path.join(data, 'db.json');
  fs.writeFileSync(file, JSON.stringify({
    products: [{ id: 1, name: 'Rice', hsn: '1006', price: 100, stock: 100, reserved: 2 }],
    customers: [{ id: 1, name: 'Synthetic customer', creditLimit, openingBalance: 100 }, { id: 2, name: 'Other', openingBalance: 100 }]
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
  const customers = async () => (await fetch('http://127.0.0.1:' + port + '/api/customers')).json();
  return { post, customers, close, message, release: () => child.send('publish') };
}

const settle = '/customers/1/settle';

test('B5 zero, default and legacy decimal limits share one display and enforcement policy', async t => {
  const f = fixture(t, 0);
  const app = await start(t, f);
  for (const [limit, expected, opening] of [
    [0, 0, 0], ['0', 0, 0], [undefined, 5000, 5000], [null, 5000, 5000],
    [' 205.00 ', 205, 205], [-1, null, 0], ['bad', null, 0],
    [true, null, 0], [false, null, 0], [{}, null, 0], ['', null, 0], ['1e3', null, 0]
  ]) {
    await f.store.transact(db => {
      Object.assign(db.customers[0], { creditLimit: limit, openingBalance: opening });
      return { commit: true };
    });
    const before = f.snapshot();
    const displayed = (await app.customers()).customers[0].creditLimit;
    const status = (await app.post('/orders', order, 'rejected-limit')).status;
    assert.deepEqual([displayed, status, f.snapshot()], [expected, 409, before], String(limit));
  }
});

test('B5 exact rounded balance is accepted and one paisa over or already over is rejected', async t => {
  const f = fixture(t, 205);
  const app = await start(t, f);
  await f.store.transact(db => {
    db.customers[0].openingBalance = 100.004;
    return { commit: true };
  });
  assert.equal((await app.post('/orders', order, 'exact')).status, 201);
  assert.equal(f.store.read().customers[0].balance, 205);
  for (const [openingBalance, creditLimit] of [[100.01, 310], [400, 205]]) {
    await f.store.transact(db => {
      Object.assign(db.customers[0], { openingBalance, creditLimit });
      return { commit: true };
    });
    const before = f.snapshot();
    assert.equal((await app.post('/orders', order, 'above')).status, 409);
    assert.equal(f.snapshot(), before);
  }
});

test('B5 zero-limit customers may settle dues and buy with cash', async t => {
  const f = fixture(t, 0);
  const app = await start(t, f);
  assert.equal((await app.post(settle, { amount: 10 })).status, 201);
  assert.equal((await app.post('/orders', { ...order, paymentMode: 'cash' })).status, 201);
  assert.equal(f.store.read().customers[0].balance, 90);
});

test('B6 rejects fractional paisa and unsupported or unsafe inputs without publication', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  const before = f.snapshot();
  const rejected = [];
  for (const amount of [0.004, '0.005', 10.255, 0, -1, '', 'bad', null, true, [], {}, '1e2',
    '0x10', Number.MAX_SAFE_INTEGER, '9999999999999999999.00']) {
    const response = await app.post(settle, { amount }, 'invalid');
    if (response.status !== 400) rejected.push(amount);
  }
  assert.equal((await app.post(settle, '{"amount":1e309}')).status, 400);
  assert.deepEqual(rejected, []);
  assert.equal(f.snapshot(), before);
});

test('B6 applies whole paisa consistently across receipts, balances, and normalized audits', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  for (const [input, amount, total] of [[1, 1, 1], [0.1, 0.1, 1.1], [0.2, 0.2, 1.3], [' 00.0100 ', 0.01, 1.31], ['10.29', 10.29, 11.6]]) {
    const result = await app.post(settle, { amount: input });
    assert.equal(result.status, 201);
    assert.equal(result.body.settlement.amount, amount);
    assert.equal(result.body.customer.totalSettled, total);
    assert.equal(result.body.customer.balance, Number((100 - total).toFixed(2)));
    assert.equal(f.store.read().auditLog[0].details, 'Synthetic customer settled ₹' + amount + ' via UPI');
  }
});

test('B6 preserves legacy fractional history and permits overpayment', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  await f.store.transact(db => {
    db.customers[0].openingBalance = '100.006';
    db.customers[0].totalSettled = '0.004';
    db.settlements.push({ id: 500, amount: 0.004 });
    return { commit: true };
  });
  const result = await app.post(settle, { amount: '100.10' });
  assert.equal(result.status, 201);
  assert.equal(result.body.customer.totalSettled, 100.104);
  assert.equal(result.body.customer.balance, -0.1);
  assert.equal(f.store.read().settlements[1].amount, 0.004);
  assert.equal(f.store.read().customers[0].openingBalance, '100.006');
});

function onceOnly(f) {
  const db = f.store.read();
  assert.equal(db.settlements.length, 1);
  assert.equal(db.nextSettlementId, 502);
  assert.equal(db.customers[0].totalSettled, 10.25);
  assert.equal(db.customers[0].balance, 89.75);
  assert.deepEqual(db.auditLog.map(x => x.action), ['KHATA_SETTLEMENT']);
}

test('R1 matching attempts replay, conflicting amount or customer rejects, and a distinct key can pay again', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  const first = await app.post(settle, { amount: 10.25 }, '__proto__');
  assert.equal(first.status, 201);
  assert.deepEqual(await app.post(settle, { amount: 10.25 }, '__proto__'), first);
  onceOnly(f);
  const before = f.snapshot();
  assert.equal((await app.post(settle, { amount: 11 }, '__proto__')).status, 409);
  assert.equal((await app.post('/customers/2/settle', { amount: 10.25 }, '__proto__')).status, 409);
  assert.equal(f.snapshot(), before);
  assert.equal((await app.post(settle, { amount: 10.25 }, 'another')).status, 201);
  assert.deepEqual(f.store.read().settlements.map(x => x.id), [502, 501]);
});

test('R1 concurrent processes replay one committed receipt', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const first = await start(t, f, 'gate');
  const second = await start(t, f);
  const a = first.post(settle, { amount: 10.25 }, 'shared');
  a.catch(() => {});
  await first.message('entered');
  const b = second.post(settle, { amount: 10.25 }, 'shared');
  b.catch(() => {});
  await second.message('attempted');
  first.release();
  const [one, two] = await Promise.all([a, b]);
  assert.equal(one.status, 201);
  assert.deepEqual(two, one);
  onceOnly(f);
});

test('R1 lost response retries after restart even when current balance changes', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const app = await start(t, f);
  await assert.rejects(app.post(settle, { amount: 10.25 }, 'lost', { 'x-test-drop-response': '1' }), /fetch failed/);
  onceOnly(f);
  await app.close();
  await f.store.transact(db => {
    db.customers[0].totalSettled = 25;
    db.customers[0].balance = 75;
    return { commit: true };
  });
  const before = f.snapshot();
  const restarted = await start(t, f);
  const result = await restarted.post(settle, { amount: 10.25 }, 'lost');
  assert.equal(result.status, 201);
  assert.equal(result.body.settlement.id, 501);
  assert.equal(result.body.customer.balance, 89.75);
  assert.equal(f.snapshot(), before);
});

test('R1 failed validation and publication leave replay absent and both operation namespaces work', async t => {
  const f = fixture(t);
  const app = await start(t, f, 'break');
  const before = f.snapshot();
  assert.equal((await app.post(settle, { amount: 0 }, 'same')).status, 400);
  assert.equal((await app.post(settle, { amount: 10 }, 'same')).status, 500);
  assert.equal(f.snapshot(), before);
  const orderResult = await app.post('/orders', order, 'same');
  const payment = await app.post(settle, { amount: 10 }, 'same');
  assert.equal(orderResult.status, 201);
  assert.equal(payment.status, 201);
  assert.deepEqual(await app.post('/orders', order, 'same'), orderResult);
  assert.deepEqual(await app.post(settle, { amount: 10 }, 'same'), payment);
});

test('R1 malformed keys reject and keyless payments remain independent', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  const before = f.snapshot();
  for (const key of ['', 'x y', 'x'.repeat(129), 'a,b']) {
    assert.equal((await app.post(settle, { amount: 1 }, key)).status, 400);
    assert.equal(f.snapshot(), before);
  }
  for (let i = 0; i < 2; i++) assert.equal((await app.post(settle, { amount: 1 })).status, 201);
  assert.equal(f.store.read().settlements.length, 2);
});
test('B6 large supported whole-paisa payments keep the exact cent in receipt, ledger and listing', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  await f.store.transact(db => {
    db.customers[0].openingBalance = 0;
    return { commit: true };
  });
  const amount = 45035996273704.91;
  const result = await app.post(settle, { amount: String(amount) });
  assert.equal(result.status, 201);
  assert.equal(result.body.settlement.amount, amount);
  assert.equal(result.body.customer.totalSettled, amount);
  assert.equal(result.body.customer.balance, -amount);
  assert.equal((await app.customers()).customers[0].balance, -amount);
});
test('B6 rejects a payment when saving it would change the legacy fractional remainder', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  await f.store.transact(db => {
    db.customers[0].totalSettled = 0.004;
    return { commit: true };
  });
  const before = f.snapshot();
  assert.equal((await app.post(settle, { amount: '45035996273704.90' }, 'preserve-fraction')).status, 400);
  assert.equal(f.snapshot(), before);
});
test('B6 cancellation of large legacy operands gives an exact small balance', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  await f.store.transact(db => {
    Object.assign(db.customers[0], { openingBalance: 45035996273705.02, totalSettled: 45035996273704 });
    return { commit: true };
  });
  const result = await app.post(settle, { amount: '0.90' });
  assert.equal(result.status, 201);
  assert.equal(result.body.customer.balance, 0.12);
  assert.equal((await app.customers()).customers[0].balance, 0.12);
});
test('B6 rejects when a legacy decimal string has significant digits beyond numeric storage', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  await f.store.transact(db => {
    db.customers[0].totalSettled = '0.0040000000000000001';
    return { commit: true };
  });
  const before = f.snapshot();
  assert.equal((await app.post(settle, { amount: '1.00' }, 'string-fraction')).status, 400);
  assert.equal(f.snapshot(), before);
});
test('B6 wire precision rejects rounded numeric tokens and duplicate top-level amounts', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  const before = f.snapshot();
  const examples = [
    '{"amount":1.00000000000000001}',
    '{"amount":1.00000000000000001e0}',
    '{"amount":4e-3}',
    '{"amount":"0.004","amount":1}',
    String.raw`{"amount":1,"am\u006funt":2}`
  ];
  const statuses = [];
  for (const body of examples) statuses.push((await app.post(settle, body, 'wire')).status);
  assert.deepEqual(statuses, examples.map(() => 400));
  assert.equal(f.snapshot(), before);
});

test('B6 wire validation accepts exact decimals and scientific numbers and ignores nested amount fields', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  for (const [body, amount] of [
    ['{"amount":1.000}', 1], ['{"amount":1.25}', 1.25], ['{"amount":1e-2}', 0.01],
    ['{"amount":125e-2}', 1.25], [String.raw`{"nested":{"amount":0.004},"am\u006funt":2}`, 2]
  ]) {
    const result = await app.post(settle, body);
    assert.equal(result.status, 201);
    assert.equal(result.body.settlement.amount, amount);
  }
});

test('B6 settlement JSON uses existing malformed and size errors without changing unrelated endpoints', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  const before = f.snapshot();
  assert.equal((await app.post(settle, '{"amount":1,')).status, 400);
  assert.equal((await app.post(settle, { amount: 1, note: 'x'.repeat(102400) })).status, 413);
  assert.equal(f.snapshot(), before);
  const checkout = await app.post('/orders',
    '{"amount":1.00000000000000001,"status":"pending","items":[{"id":1,"qty":1}]}');
  assert.equal(checkout.status, 201);
  const dispatch = '/orders/' + checkout.body.id + '/dispatch';
  const pending = f.snapshot();
  assert.equal((await app.post(dispatch, '{"qty":1,')).status, 400);
  assert.equal((await app.post(dispatch, { note: 'x'.repeat(102400) })).status, 413);
  assert.equal(f.snapshot(), pending);
  assert.equal((await app.post(dispatch,
    '{"items":null,"items":[{"qty":1.00000000000000001}],"amount":1.00000000000000001}')).status, 200);
});
test('B6 settlement wire checks support the same JSON character encodings as the existing parser', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  const examples = [
    ['utf-7', body => Buffer.from(body, 'ascii')],
    ['utf-16', body => Buffer.from('\uFEFF' + body, 'utf16le').swap16()]
  ];
  const statuses = [];
  for (const [charset, encode] of examples) {
    const headers = { 'Content-Type': 'application/json; charset=' + charset };
    const valid = await app.post(settle, encode('{"amount":0.01}'), undefined, headers);
    const invalid = await app.post(settle, encode('{"amount":1.00000000000000001}'), undefined, headers);
    statuses.push([charset, valid.status, invalid.status]);
  }
  assert.deepEqual(statuses, [['utf-7', 201, 400], ['utf-16', 201, 400]]);
  assert.equal(f.store.read().settlements.length, 2);
});
test('B6 exact balance preserves the original digits of a large legacy opening string', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  await f.store.transact(db => {
    Object.assign(db.customers[0], { openingBalance: '-100000000000000.01', totalBilled: 100000000000000 });
    return { commit: true };
  });
  const result = await app.post(settle, { amount: '0.01' });
  assert.equal(result.status, 201);
  assert.equal(result.body.customer.balance, -0.02);
  assert.equal((await app.customers()).customers[0].balance, -0.02);
});

test('Final CP4 preserves exact credit and cancellation at large supported paisa values', () => {
  const customer = { id: 1, totalBilled: 45035996273703.96, creditLimit: 45035996273703.98 };
  const db = { customers: [customer] };
  const ledger = require('../lib/ledger');
  assert.equal(ledger.chargeOrderToKhata(db, 1, 0.02).ok, true);
  assert.equal(customer.totalBilled, customer.creditLimit);
  assert.equal(ledger.reverseOrderDebit(db, 1, 0.02).ok, true);
  assert.equal(customer.totalBilled, 45035996273703.96);
});

test('B6 long wire tokens reject without mutating any persisted state', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  const before = f.snapshot();
  const fractional = '1.' + '0'.repeat(30000) + '1';
  const invalid = [
    fractional, '1.25' + '0'.repeat(12000) + '1', '0.' + '0'.repeat(12000) + '1',
    '1e' + '9'.repeat(12000), '1e-' + '9'.repeat(12000),
    '1' + '0'.repeat(12000), '0.' + '0'.repeat(12000),
    '45035996273704.96', '1.001', '"1e0"'
  ];
  for (const [i, token] of invalid.entries()) {
    const result = await app.post(settle, '{"amount":' + token + '}', 'settlement-long-' + i);
    assert.equal(result.status, 400, 'token case ' + i);
    assert.equal(f.snapshot(), before, 'persisted bytes after token case ' + i);
  }
  const duplicate = '{"amount":' + fractional + ',"am\\u006funt":1}';
  const result = await app.post(settle, duplicate, 'settlement-long-duplicate');
  assert.equal(result.status, 400);
  assert.match(result.body.error, /appear only once/);
  assert.equal(f.snapshot(), before);
});

test('B6 long wire tokens preserve exact decimal and scientific settlements and replay', async t => {
  const f = fixture(t);
  const app = await start(t, f);
  const zeros = '0'.repeat(12000);
  const cases = [
    ['1.25' + zeros, 1.25],
    ['125' + zeros + 'e-12002', 1.25],
    ['1e-' + zeros + '2', 0.01],
    ['" 01.2500 "', 1.25]
  ];
  for (const [i, [token, expected]] of cases.entries()) {
    const raw = '{"amount":' + token + '}';
    const key = 'settlement-exact-' + i;
    const result = await app.post(settle, raw, key);
    assert.equal(result.status, 201, 'token case ' + i);
    assert.equal(result.body.settlement.amount, expected);
    const committed = f.snapshot();
    assert.deepEqual(await app.post(settle, { amount: JSON.parse(token) }, key), result);
    assert.equal(f.snapshot(), committed);
  }
  assert.equal(f.store.read().settlements.length, cases.length);
});
