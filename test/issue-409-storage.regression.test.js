const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const workspace = path.join(__dirname, '..');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shopledger-r6-test-'));
  t.after(() => {
    assert.equal(path.dirname(root), os.tmpdir());
    assert.match(path.basename(root), /^shopledger-r6-test-/);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const name of ['server.js', 'lib', 'routes', 'config.js']) {
    fs.cpSync(path.join(workspace, name), path.join(root, name), { recursive: true });
  }
  const data = path.join(root, 'data');
  const file = path.join(data, 'db.json');
  const lock = file + '.lock';
  const modulePath = path.join(root, 'lib', 'store.js');
  fs.mkdirSync(data);
  fs.writeFileSync(file, JSON.stringify({
    products: [{ id: 1, name: 'Synthetic rice', hsn: '1006', price: 100, stock: 1 }],
    customers: [{ id: 1, name: 'Synthetic customer', creditLimit: 5000, openingBalance: 100 }]
  }));
  const store = require(modulePath);
  return { root, data, file, lock, modulePath, store, bytes: () => fs.readFileSync(file, 'utf8') };
}

// The fallback exercises the original read/validate/write sequence during RED.
async function transact(store, callback) {
  if (store.transact) return store.transact(callback);
  const db = store.read();
  const result = await callback(db);
  if (result.commit) store.write(db);
  return result;
}

function addOrder(db, label = 'order') {
  const id = db.nextOrderId++;
  db.orders.push({ id, label });
  return { commit: true, id };
}

function worker(f, code) {
  const child = spawn(process.execPath, ['-e', code], {
    cwd: f.root,
    env: { ...process.env, NODE_PATH: path.join(workspace, 'node_modules') },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    windowsHide: true
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = once(child, 'exit');
  const queue = [];
  child.on('message', message => queue.push(message));
  return {
    send: message => child.send(message),
    async message(kind) {
      for (let i = 0; i < 500; i++) {
        const index = queue.findIndex(message => message.kind === kind);
        if (index !== -1) return queue.splice(index, 1)[0];
        if (child.exitCode !== null) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error('Worker did not send ' + kind + ': ' + stderr);
    },
    async exit() { assert.deepEqual(await exited, [0, null], stderr); },
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
  };
}

const writerCode = String.raw`
  const fs = require('node:fs');
  const store = require('./lib/store');
  const wait = () => new Promise(resolve => process.once('message', resolve));
  const transact = ${transact.toString()};
  (async () => {
    const { label, hold, stock } = await wait();
    const operation = transact(store, async db => {
      const outcome = { seen: db.orders.length, stock: db.products[0].stock };
      if (hold) {
        process.send({ kind: 'entered', ...outcome });
        await wait();
      }
      if (stock && db.products[0].stock < 1) return { ...outcome, commit: false };
      if (stock) db.products[0].stock--;
      const id = db.nextOrderId++;
      db.orders.push({ id, label });
      store.appendAudit(db, 'ORDER_CREATED', label);
      return { ...outcome, commit: true, id };
    });
    process.send({ kind: 'started' });
    const result = await operation;
    process.send({ kind: 'result', ...result }, () => process.disconnect());
  })().catch(error => { console.error(error); process.exitCode = 1; process.disconnect(); });
`;

async function pair(t, f, stock) {
  const first = worker(f, writerCode);
  const second = worker(f, writerCode);
  try {
    first.send({ label: 'first', hold: true, stock });
    assert.equal((await first.message('entered')).seen, 0);
    second.send({ label: 'second', stock });
    await second.message('started');
    first.send('publish');
    const results = await Promise.all([first.message('result'), second.message('result')]);
    await Promise.all([first.exit(), second.exit()]);
    return results;
  } finally {
    await Promise.all([first.stop(), second.stop()]);
  }
}

test('R6 publishes a complete JSON snapshot and reloads business and replay records together', async t => {
  const f = fixture(t);
  const result = await transact(f.store, db => {
    const result = addOrder(db);
    db.replays = { example: { orderId: result.id } };
    return result;
  });
  delete require.cache[f.modulePath];
  const reopened = require(f.modulePath).read();
  assert.equal(reopened.orders[0].id, result.id);
  assert.equal(reopened.replays.example.orderId, result.id);
  assert.equal(JSON.parse(f.bytes()).nextOrderId, 1002);
  assert.deepEqual(fs.readdirSync(f.data), ['db.json']);
});

test('R6 serialization failure preserves the previous snapshot and cleans up', async t => {
  const f = fixture(t);
  const previous = f.bytes();
  await assert.rejects(transact(f.store, db => {
    db.replays = db;
    return addOrder(db);
  }), /circular/i);
  assert.equal(f.bytes(), previous);
  assert.deepEqual(fs.readdirSync(f.data), ['db.json']);
});

test('R6 partial temporary-file write failure preserves committed bytes and cleans up', async t => {
  const f = fixture(t);
  const previous = f.bytes();
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (target, value, ...args) => {
    if (!String(value).includes('"orders"')) return write(target, value, ...args);
    write(target, String(value).slice(0, 15), ...args);
    throw new Error('injected short write');
  });
  await assert.rejects(transact(f.store, addOrder), /injected short write/);
  assert.equal(f.bytes(), previous);
  assert.deepEqual(fs.readdirSync(f.data), ['db.json']);
});

test('R6 replacement failure preserves the committed business and replay state', async t => {
  const f = fixture(t);
  const previous = f.bytes();
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination !== f.file) return rename(source, destination);
    assert.equal(path.dirname(source), f.data);
    const error = new Error('injected replacement sharing failure');
    error.code = 'EPERM';
    throw error;
  });
  await assert.rejects(transact(f.store, db => {
    db.replays = { example: true };
    return addOrder(db);
  }), /injected replacement sharing failure/);
  assert.equal(f.bytes(), previous);
  assert.deepEqual(fs.readdirSync(f.data), ['db.json']);
});

test('R6 flush failure leaves readers on the previous complete snapshot', async t => {
  const f = fixture(t);
  const previous = f.bytes();
  t.mock.method(fs, 'fsyncSync', () => { throw new Error('injected flush failure'); });
  await assert.rejects(transact(f.store, addOrder), /injected flush failure/);
  assert.equal(f.bytes(), previous);
  assert.deepEqual(fs.readdirSync(f.data), ['db.json']);
});

test('R6 readers see complete snapshots before and after actual replacement', async t => {
  const f = fixture(t);
  const previous = f.bytes();
  let observed = 0;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, destination) => {
    if (destination !== f.file) return rename(source, destination);
    assert.equal(f.bytes(), previous);
    assert.equal(JSON.parse(fs.readFileSync(source, 'utf8')).orders.length, 1);
    observed++;
    return rename(source, destination);
  });
  await transact(f.store, addOrder);
  assert.equal(observed, 1);
  assert.equal(JSON.parse(f.bytes()).orders.length, 1);
});

test('R6 Windows open destination handle cannot leave a missing or partial committed file', {
  skip: process.platform !== 'win32'
}, async t => {
  const f = fixture(t);
  const previous = f.bytes();
  const reader = fs.openSync(f.file, 'r');
  let replaced = false;
  try {
    try {
      await transact(f.store, addOrder);
      replaced = true;
    } catch (error) {
      assert.ok(['EPERM', 'EACCES', 'EBUSY'].includes(error.code), error.message);
      assert.equal(f.bytes(), previous);
      assert.deepEqual(fs.readdirSync(f.data), ['db.json']);
      t.diagnostic('Open destination blocked replacement with ' + error.code);
    }
    assert.equal(fs.readFileSync(reader, 'utf8'), previous);
  } finally {
    fs.closeSync(reader);
  }
  if (!replaced) await transact(f.store, addOrder);
  assert.equal(f.store.read().orders.length, 1);
  assert.deepEqual(fs.readdirSync(f.data), ['db.json']);
});

test('R6 two coordinated processes publish distinct updates and IDs', { timeout: 12000 }, async t => {
  const f = fixture(t);
  const [first, second] = await pair(t, f, false);
  assert.deepEqual([first.id, second.id], [1001, 1002]);
  assert.deepEqual([first.seen, second.seen], [0, 1]);
  assert.deepEqual(f.store.read().orders.map(order => order.label), ['first', 'second']);
  assert.equal(f.store.read().auditLog.length, 2);
});

test('R6 a racing writer validates the latest stock and skips publication on rejection', { timeout: 12000 }, async t => {
  const f = fixture(t);
  const [first, second] = await pair(t, f, true);
  assert.equal(first.commit, true);
  assert.deepEqual(second, { kind: 'result', seen: 1, stock: 0, commit: false });
  const db = f.store.read();
  assert.equal(db.orders.length, 1);
  assert.equal(db.nextOrderId, 1002);
  assert.equal(db.auditLog.length, 1);
});

test('R6 declining validation discards staged mutations and exceptions release locks', async t => {
  const f = fixture(t);
  const previous = f.bytes();
  await transact(f.store, db => {
    addOrder(db);
    return { commit: false };
  });
  assert.equal(f.bytes(), previous);
  await assert.rejects(transact(f.store, db => {
    addOrder(db);
    throw new Error('validation raised');
  }), /validation raised/);
  assert.equal(f.bytes(), previous);
  assert.deepEqual(fs.readdirSync(f.data), ['db.json']);
  assert.equal((await transact(f.store, addOrder)).id, 1001);
});

test('R6 contention yields to the event loop and fails closed for live or ambiguous locks', { timeout: 8000 }, async t => {
  const f = fixture(t);
  const previous = f.bytes();
  for (const token of [JSON.stringify({ pid: process.pid, token: 'another acquisition' }), '']) {
    fs.writeFileSync(f.lock, token);
    let ticked = false;
    const timer = setTimeout(() => { ticked = true; }, 20);
    try {
      await assert.rejects(transact(f.store, addOrder), { status: 503 });
      assert.equal(ticked, true);
      assert.equal(fs.readFileSync(f.lock, 'utf8'), token);
      assert.equal(f.bytes(), previous);
    } finally {
      clearTimeout(timer);
      fs.unlinkSync(f.lock);
    }
  }
});

test('R6 manual offline recovery of a verified exited owner restores writes', { timeout: 8000 }, async t => {
  const f = fixture(t);
  const child = worker(f, String.raw`
    const fs = require('node:fs');
    const store = require('./lib/store');
    const leave = () => new Promise(() => {
      process.send({ kind: 'owner', pid: process.pid }, () => process.exit(0));
    });
    if (store.transact) store.transact(leave);
    else {
      fs.writeFileSync('./data/db.json.lock', JSON.stringify({ pid: process.pid }));
      leave();
    }
  `);
  try {
    const { pid } = await child.message('owner');
    await child.exit();
    assert.equal(JSON.parse(fs.readFileSync(f.lock, 'utf8')).pid, pid);
    await assert.rejects(transact(f.store, addOrder), { status: 503 });
    assert.equal(f.store.read().orders.length, 0);
    // The owned child exited and no other processes can access this fixture.
    fs.renameSync(f.lock, f.lock + '.quarantined');
    assert.equal((await transact(f.store, addOrder)).id, 1001);
  } finally {
    await child.stop();
  }
});

test('R6 refuses publication and preserves a different ownership token during cleanup', async t => {
  const f = fixture(t);
  const previous = f.bytes();
  await assert.rejects(transact(f.store, db => {
    fs.writeFileSync(f.lock, 'different owner');
    return addOrder(db);
  }), /ownership/i);
  assert.equal(fs.readFileSync(f.lock, 'utf8'), 'different owner');
  assert.equal(f.bytes(), previous);
});

test('R6 checkout, cancellation and settlement share contention handling and never falsely succeed', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const child = worker(f, String.raw`
    const server = require('./server').listen(0, '127.0.0.1', () =>
      process.send({ kind: 'listening', port: server.address().port }));
    process.on('message', () => server.close(() => process.disconnect()));
  `);
  try {
    const { port } = await child.message('listening');
    const post = (route, body = {}) => fetch('http://127.0.0.1:' + port + '/api' + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const checkout = { items: [{ id: 1, qty: 1 }], paymentMode: 'khata', customerId: 1 };
    const placed = await post('/orders', checkout);
    assert.equal(placed.status, 201);
    assert.equal((await placed.json()).id, 1001);
    const previous = f.bytes();
    fs.writeFileSync(f.lock, 'maintenance test');
    const statuses = [];
    for (const [route, body] of [['/orders', checkout], ['/orders/1001/cancel'], ['/customers/1/settle', { amount: 10 }]]) {
      const response = await post(route, body);
      statuses.push(response.status);
      await response.text();
    }
    assert.deepEqual(statuses, [503, 503, 503]);
    assert.equal(f.bytes(), previous);
    assert.equal(fs.readFileSync(f.lock, 'utf8'), 'maintenance test');
    fs.unlinkSync(f.lock);
    const rejected = await post('/orders', checkout);
    assert.equal(rejected.status, 409);
    await rejected.text();
    assert.equal(f.bytes(), previous);
    const cancelled = await post('/orders/1001/cancel');
    assert.equal(cancelled.status, 200);
    await cancelled.json();
    const settled = await post('/customers/1/settle', { amount: 10 });
    assert.equal(settled.status, 201);
    await settled.json();
    assert.deepEqual(f.store.read().auditLog.map(entry => entry.action),
      ['KHATA_SETTLEMENT', 'ORDER_CANCELLED', 'ORDER_CREATED']);
    child.send('close');
    await child.exit();
  } finally {
    await child.stop();
  }
});
for (const boundary of ['before rename', 'after rename']) {
  test('R6 controlled process exit ' + boundary + ' leaves a complete committed snapshot', { timeout: 8000 }, async t => {
    const f = fixture(t);
    const child = worker(f, String.raw`
      const fs = require('node:fs');
      const store = require('./lib/store');
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (${JSON.stringify(boundary)} === 'after rename') rename(from, to);
        // Exit at this exact boundary before normal cleanup can run.
        process.exit(0);
      };
      store.transact(db => {
        db.orders.push({ id: db.nextOrderId++ });
        db.replays = { example: true };
        return { commit: true };
      }).catch(error => { console.error(error); process.exit(1); });
    `);
    try {
      await child.exit();
      const committed = boundary === 'after rename';
      const snapshot = f.store.read();
      assert.equal(snapshot.orders.length, Number(committed));
      assert.equal(snapshot.replays?.example, committed ? true : undefined);
      const leftovers = fs.readdirSync(f.data).filter(name => name.endsWith('.tmp'));
      assert.equal(leftovers.length, committed ? 0 : 1);
      assert.ok(fs.existsSync(f.lock));
      if (leftovers.length) {
        const staged = JSON.parse(fs.readFileSync(path.join(f.data, leftovers[0]), 'utf8'));
        assert.equal(staged.orders[0].id, 1001);
        assert.equal(staged.replays.example, true);
      }
    } finally {
      await child.stop();
    }
  });
}

test('R6 reports a temporary file that cannot be removed after a write failure', async t => {
  const f = fixture(t);
  const previous = f.bytes();
  const unlink = fs.unlinkSync;
  const warning = t.mock.method(process, 'emitWarning', () => {});
  t.mock.method(fs, 'fsyncSync', () => { throw new Error('injected flush failure'); });
  t.mock.method(fs, 'unlinkSync', file => {
    if (String(file).endsWith('.tmp')) throw new Error('injected cleanup failure');
    return unlink(file);
  });
  await assert.rejects(transact(f.store, addOrder), /injected flush failure/);
  assert.equal(f.bytes(), previous);
  assert.equal(fs.existsSync(f.lock), false);
  const leftovers = fs.readdirSync(f.data).filter(name => name.endsWith('.tmp'));
  assert.equal(leftovers.length, 1);
  assert.match(warning.mock.calls[0].arguments[0], /injected cleanup failure/);
  assert.ok(warning.mock.calls[0].arguments[0].includes(leftovers[0]));
});

test('R6 independently running HTTP writers preserve checkout and settlement together', { timeout: 14000 }, async t => {
  const f = fixture(t);
  function webWorker(hold) {
    return worker(f, String.raw`
      const store = require('./lib/store');
      const transact = store.transact;
      store.transact = callback => {
        const result = transact(async db => {
          if (${hold}) {
            await new Promise(resolve => {
              process.once('message', resolve);
              process.send({ kind: 'entered' });
            });
          }
          return callback(db);
        });
        process.send({ kind: 'started' });
        return result;
      };
      const server = require('./server').listen(0, '127.0.0.1', () => {
        process.send({ kind: 'listening', port: server.address().port });
      });
      process.on('message', message => {
        if (message === 'close') server.close(() => process.disconnect());
      });
    `);
  }
  const checkout = webWorker(true);
  const settlement = webWorker(false);
  const requests = [];
  try {
    const [first, second] = await Promise.all([checkout.message('listening'), settlement.message('listening')]);
    const post = (port, route, body) => fetch('http://127.0.0.1:' + port + '/api' + route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    requests.push(post(first.port, '/orders', {
      items: [{ id: 1, qty: 1 }], paymentMode: 'khata', customerId: 1
    }));
    await checkout.message('entered');
    requests.push(post(second.port, '/customers/1/settle', { amount: 10 }));
    await settlement.message('started');
    checkout.send('publish');
    const responses = await Promise.all(requests);
    assert.deepEqual(responses.map(response => response.status), [201, 201]);
    await Promise.all(responses.map(response => response.json()));
    const db = f.store.read();
    assert.equal(db.products[0].stock, 0);
    assert.deepEqual(db.orders.map(order => order.id), [1001]);
    assert.deepEqual(db.settlements.map(payment => payment.id), [501]);
    assert.deepEqual([db.nextOrderId, db.nextSettlementId], [1002, 502]);
    assert.deepEqual([db.customers[0].totalBilled, db.customers[0].totalSettled, db.customers[0].balance], [105, 10, 195]);
    assert.deepEqual(db.auditLog.map(entry => entry.action), ['KHATA_SETTLEMENT', 'ORDER_CREATED']);
    for (const child of [checkout, settlement]) child.send('close');
    await Promise.all([checkout.exit(), settlement.exit()]);
  } finally {
    await Promise.all([checkout.stop(), settlement.stop()]);
    await Promise.allSettled(requests);
  }
});
