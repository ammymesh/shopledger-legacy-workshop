const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const script = new vm.Script(read('public/js/app.js'));
const fullTotals = total => ({ totals: { subtotal: total, discount: 0, tax: 0, total } });

function browser() {
  const elements = new Map();
  const requests = [];
  const saved = new Map();
  const control = { throwNext: null };
  const chips = ['SAVE10', 'FLAT50', 'WELCOME', 'WHOLESALE15'].map(code => ({ getAttribute: () => code }));
  const element = id => {
    if (!elements.has(id)) elements.set(id, { value: '', style: {}, textContent: '', innerHTML: '', disabled: false });
    return elements.get(id);
  };
  class Xhr {
    timeout = 0;
    headers = {};
    open(method, url) {
      if (control.throwNext === 'open') { control.throwNext = null; throw Error('setup failure'); }
      this.method = method;
      this.url = url;
    }
    setRequestHeader(name, value) { this.headers[name.toLowerCase()] = value; }
    send(body) {
      if (control.throwNext === 'send') { control.throwNext = null; throw Error('send failure'); }
      this.body = body;
      requests.push(this);
    }
    emit(event) { this['on' + event]?.(); }
    respond(status, body, raw = false) {
      this.status = status;
      this.responseText = raw ? body : JSON.stringify(body);
      this.emit('load');
    }
  }
  const window = {
    crypto: webcrypto, confirm: () => true,
    sessionStorage: {
      getItem: key => saved.get(key) ?? null,
      setItem: (key, value) => saved.set(key, String(value)),
      removeItem: key => saved.delete(key)
    }
  };
  const document = { getElementById: element, querySelector: element,
    querySelectorAll: query => query === '#promo-chips .promo-chip' ? chips : [] };
  const context = vm.createContext({ document, XMLHttpRequest: Xhr, window });
  script.runInContext(context);
  context.allProducts = [{ id: 1, name: 'Rice', sku: 'R', price: 100, stock: 10 }];
  element('order-status').value = 'completed';
  element('settle-customer').value = '1';
  element('settle-amount').value = '10.25';
  const matches = url => requests.filter(request => request.url === url);
  const qty = (value, badInput) => window.onQtyInput(1, value, badInput);
  const coupon = value => {
    element('coupon').value = value;
    element('coupon').oninput();
  };
  return { window, element, context, requests, control, saved, matches,
    latest: url => matches(url).at(-1), qty, coupon, chips };
}

const preview = '/api/pricing/preview';
const checkout = '/api/orders';
const settlement = '/api/customers/1/settle';
const total = ui => ui.element('preview-total').textContent;

test('B2 latest quantity wins and stale success or error is ignored', () => {
  const ui = browser();
  ui.qty('1');
  const first = ui.latest(preview);
  ui.qty('2');
  const second = ui.latest(preview);
  second.respond(200, fullTotals(200));
  first.respond(200, fullTotals(100));
  first.respond(400, { error: 'Old error' });
  assert.equal(total(ui), '₹200.00');
  assert.doesNotMatch(ui.element('coupon-feedback').textContent, /Old error/);
});

test('B2 clearing or changing and removing coupons invalidates all prior responses', () => {
  const ui = browser();
  ui.qty('1');
  const first = ui.latest(preview);
  ui.coupon('WELCOME');
  const second = ui.latest(preview);
  ui.coupon('SAVE10');
  const third = ui.latest(preview);
  ui.coupon('');
  ui.latest(preview).respond(200, fullTotals(100));
  second.respond(200, fullTotals(95));
  third.respond(400, { error: 'Obsolete coupon' });
  assert.equal(total(ui), '₹100.00');
  ui.element('clear-cart').onclick();
  first.respond(200, fullTotals(100));
  assert.equal(total(ui), '₹0.00');
});

test('B2 pending and failed latest previews do not present old totals as current', () => {
  const ui = browser();
  ui.qty('1');
  ui.latest(preview).respond(200, fullTotals(100));
  ui.qty('2');
  assert.notEqual(total(ui), '₹100.00');
  ui.latest(preview).respond(503, 'Unavailable');
  assert.equal(total(ui), '—');
  assert.match(ui.element('coupon-feedback').textContent, /retry|unavailable/i);
});

test('B2 checkout invalidates old previews and an edited replay keeps its cart and fresh preview', () => {
  const ui = browser();
  ui.qty('1');
  const initial = ui.latest(preview);
  ui.element('place').onclick();
  ui.latest(checkout).respond(201, { id: 1001, total: 105 });
  initial.respond(200, fullTotals(105));
  assert.equal(total(ui), '₹0.00');

  ui.qty('1');
  ui.element('place').onclick();
  ui.latest(checkout).emit('error');
  ui.qty('2');
  const old = ui.latest(preview);
  ui.element('place').onclick();
  ui.latest(checkout).respond(201, { id: 1002, total: 105 });
  ui.latest(preview).respond(200, fullTotals(210));
  old.respond(200, fullTotals(195));
  assert.equal(total(ui), '₹210.00');
  assert.equal(ui.context.cartQuantities[1], 2);
});

test('B2 invalid quantity edits block preview and checkout, while zero or blank removes the line', () => {
  const ui = browser();
  ui.qty('2');
  const before = ui.matches(preview).length;
  for (const [input, badInput] of [['2.5', false], ['2bad', false], ['1e2', false], ['-1', false], ['9007199254740992', false], ['', true]]) {
    ui.qty(input, badInput);
    ui.element('place').onclick();
    assert.equal(ui.matches(preview).length, before, input);
    assert.equal(ui.matches(checkout).length, 0, input);
    assert.match(ui.element('coupon-feedback').textContent, /quantity|whole/i);
  }
  for (const remove of ['0', '']) {
    ui.qty(remove);
    assert.equal(total(ui), '₹0.00');
    assert.equal(ui.matches(preview).length, before);
  }
  ui.qty('02');
  assert.equal(JSON.parse(ui.latest(preview).body).items[0].qty, 2);
});

test('R3 shared GET and POST preserve HTTP statuses and complete once', () => {
  const ui = browser();
  for (const code of [200, 400, 409, 503]) {
    const observed = [];
    ui.context.get('/probe', (...args) => observed.push(args));
    const get = ui.latest('/probe');
    assert.ok(get.timeout > 0);
    get.respond(code, { error: 'test' });
    get.emit('error');
    get.respond(code, { error: 'duplicate' });
    assert.equal(observed.length, 1);
    assert.equal(observed[0][1], code);
    const posts = [];
    ui.context.post('/write', {}, (...args) => posts.push(args));
    const post = ui.latest('/write');
    post.respond(code, { error: 'test' });
    post.emit('timeout');
    assert.equal(posts.length, 1);
    assert.equal(posts[0][0], code);
    assert.equal(posts[0][1].error, 'test');
  }
});

test('R3 transport, malformed bodies and synchronous failures each terminate exactly once', () => {
  const ui = browser();
  for (const event of ['error', 'timeout', 'abort', 'malformed', 'open', 'send']) {
    const observed = [];
    if (['open', 'send'].includes(event)) ui.control.throwNext = event;
    ui.context.post('/probe-' + event, {}, (...args) => observed.push(args));
    const xhr = ui.latest('/probe-' + event);
    if (xhr) {
      if (event === 'malformed') xhr.respond(200, '<html>', true);
      else xhr.emit(event);
      xhr.respond(201, { id: 1 });
    }
    assert.equal(observed.length, 1, event);
    assert.equal(observed[0][1], null, event);
    assert.ok(observed[0][2], event);
  }
});

for (const [route, buttonId, messageId, success] of [
  [checkout, 'place', 'msg', { id: 1001, total: 105 }],
  [settlement, 'btn-record-settlement', 'khata-msg', { ok: true, settlement: { id: 501 }, customer: { name: 'C', balance: 89.75 } }]
]) {
  test('R3 ' + route + ' keeps original attempts through uncertain results and allows a fresh confirmed attempt', () => {
    const ui = browser();
    ui.qty('1');
    const button = ui.element(buttonId);
    button.onclick();
    const original = ui.latest(route);
    for (const event of ['error', 'timeout', 'abort', 'busy', 'conflict', 'unexpected']) {
      const xhr = ui.latest(route);
      if (event === 'busy') xhr.respond(503, { error: 'Storage busy' });
      else if (event === 'conflict') xhr.respond(409, { error: 'Key conflict', code: 'IDEMPOTENCY_CONFLICT' });
      else if (event === 'unexpected') xhr.respond(201, {});
      else xhr.emit(event);
      assert.equal(button.disabled, false);
      const message = ui.element(messageId);
      assert.match(message.textContent || message.innerHTML, /retry|check|uncertain|confirm/i);
      assert.equal(ui.saved.size, 1);
      button.onclick();
      assert.equal(ui.latest(route).headers['idempotency-key'], original.headers['idempotency-key']);
      assert.equal(ui.latest(route).body, original.body);
    }
    ui.latest(route).respond(201, success);
    assert.equal(ui.saved.size, 0);
    ui.qty('1');
    ui.element('settle-amount').value = '10.25';
    button.onclick();
    assert.notEqual(ui.latest(route).headers['idempotency-key'], original.headers['idempotency-key']);
  });
}

test('R3 dispatch and cancellation release on transport loss and recommend safe refresh or retry', () => {
  for (const action of ['dispatch', 'cancel']) {
    const ui = browser();
    const url = '/api/orders/1/' + action;
    ui.window[action + 'Order'](1);
    ui.latest(url).emit('timeout');
    const button = ui.element(action + '-order-1');
    assert.equal(button.disabled, false);
    assert.match(ui.element('orders-action-msg').textContent, /retry|refresh/i);
    ui.window[action + 'Order'](1);
    assert.equal(ui.matches(url).length, 2);
  }
});

test('R3 read failures show stale-data feedback and a successful retry clears it', () => {
  const ui = browser();
  const scenarios = [
    ['/api/products', 'products', []],
    ['/api/customers', 'customers', { customers: [], settlements: [] }],
    ['/api/reports/dashboard', 'dashboard', { summary: {
      grossRevenue: 0, totalTaxCollected: 0, totalDiscountGiven: 0, totalOrders: 0,
      activeOrdersCount: 0, pendingCount: 0, cancelledCount: 0, totalKhataReceivable: 0,
      inventory: { totalSkus: 0, outOfStockCount: 0, lowStockCount: 0 },
      reconciliationMismatchCount: 0, reconciliationTotalDelta: 0
    } }],
    ['/api/reports/gst-reconciliation', 'audit', { rows: [], totalChecked: 0, mismatchCount: 0, totalDelta: 0 }]
  ];
  for (const [route, kind, body] of scenarios) {
    ui.latest(route).emit('error');
    assert.equal(ui.element('read-' + kind).hidden, false);
    assert.match(ui.element('read-' + kind + '-text').textContent, /could not|out of date/i);
    ui.element('retry-' + kind).onclick();
    ui.latest(route).respond(200, body);
    assert.equal(ui.element('read-' + kind).hidden, true);
  }
  ui.element('btn-filter-orders').onclick();
  ui.requests.at(-1).respond(200, { unexpected: true });
  assert.equal(ui.element('read-orders').hidden, false);
  ui.element('retry-orders').onclick();
  ui.requests.at(-1).respond(200, []);
  assert.equal(ui.element('read-orders').hidden, true);
});

test('R4 native coupon buttons have names, visible focus styling and single click activation', () => {
  const ui = browser();
  const html = read('public/index.html');
  const css = read('public/css/style.css');
  ui.qty('1');
  for (const [index, code] of ['SAVE10', 'FLAT50', 'WELCOME', 'WHOLESALE15'].entries()) {
    assert.match(html, new RegExp('<button(?=[^>]*type="button")(?=[^>]*data-code="' + code + '")[^>]*>' + code + '</button>'));
    const before = ui.matches(preview).length;
    ui.chips[index].onclick();
    assert.equal(ui.matches(preview).length, before + 1);
    assert.equal(JSON.parse(ui.latest(preview).body).coupon, code);
    assert.equal(ui.chips[index].onkeydown, undefined);
  }
  assert.match(css, /\.promo-chip:focus-visible\s*\{[^}]*outline/);
});
test('R3 malformed rows preserve last-good views and expose retry feedback', () => {
  const ui = browser();
  const good = ui.context.allProducts[0];
  const checks = [
    ['/api/products', 'products', [null]],
    ['/api/customers', 'customers', { customers: [null], settlements: [] }],
    ['/api/reports/gst-reconciliation', 'audit', { rows: [null] }]
  ];
  for (const [route, view, payload] of checks) {
    assert.doesNotThrow(() => ui.latest(route).respond(200, payload));
    assert.equal(ui.element('read-' + view).hidden, false, view);
  }
  ui.element('retry-orders').onclick();
  assert.doesNotThrow(() => ui.requests.at(-1).respond(200, [{ id: 1, items: [null] }]));
  assert.equal(ui.element('read-orders').hidden, false);
  assert.equal(ui.context.allProducts[0], good);
});

test('R3 checkout customer refresh preserves edits made after the write response', () => {
  const ui = browser();
  const select = ui.element('customer-select');
  Object.defineProperty(select, 'innerHTML', {
    set(value) { this.markup = value; this.value = ''; },
    get() { return this.markup; }
  });
  select.value = '1';
  ui.qty('1');
  ui.element('place').onclick();
  ui.latest(checkout).respond(201, { id: 1001, total: 105 });
  select.value = '2';
  ui.latest('/api/customers').respond(200, {
    customers: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }]
  });
  assert.equal(select.value, '2');
});
test('B2 confirmed checkout clears catalog quantities even if the products refresh fails', () => {
  const ui = browser();
  ui.qty('1');
  ui.element('pos-search').oninput();
  assert.match(ui.element('#products tbody').innerHTML, /value="1" id="qty-1"/);
  ui.element('place').onclick();
  ui.latest(checkout).respond(201, { id: 1001, total: 105 });
  ui.latest('/api/products').emit('timeout');
  assert.equal(total(ui), '₹0.00');
  assert.match(ui.element('#products tbody').innerHTML, /value="0" id="qty-1"/);
});

test('B2 a stale error delivered for the first time cannot replace a successful quote', () => {
  const ui = browser();
  ui.qty('1');
  const earlier = ui.latest(preview);
  ui.qty('2');
  ui.latest(preview).respond(200, fullTotals(200));
  earlier.respond(503, { error: 'Old failure' });
  assert.equal(total(ui), '₹200.00');
  assert.equal(ui.element('coupon-feedback').textContent, '');
  assert.equal(ui.element('retry-preview').hidden, true);
});
test('R3 catalog refresh keeps supported numeric-string product IDs usable', () => {
  const ui = browser();
  ui.latest('/api/products').respond(200, [{ id: '01', name: 'Legacy rice', sku: 'L', price: 100 }]);
  assert.equal(ui.element('read-products').hidden, true);
  ui.window.onQtyInput('01', '2');
  assert.deepEqual(JSON.parse(ui.latest(preview).body).items.map(item => [item.id, item.qty]), [['01', 2]]);
});
test('B2 distinct numeric-string catalog IDs cannot select each other', () => {
  const ui = browser();
  ui.latest('/api/products').respond(200, [
    { id: '01', name: 'First', sku: 'F', price: 100 },
    { id: '1', name: 'Second', sku: 'S', price: 100 }
  ]);
  const html = ui.element('#products tbody').innerHTML;
  assert.match(html, /id="qty-01"/);
  assert.match(html, /id="qty-1"/);
  ui.window.onQtyInput('01', '1');
  assert.deepEqual(JSON.parse(ui.latest(preview).body).items.map(item => item.id), ['01']);
});

test('R3 visiting Khata during unresolved checkout retains edited checkout customer', () => {
  const ui = browser();
  const select = ui.element('customer-select');
  Object.defineProperty(select, 'innerHTML', {
    set(value) { this.markup = value; this.value = ''; },
    get() { return this.markup; }
  });
  select.value = '1';
  ui.qty('1');
  ui.element('place').onclick();
  ui.latest(checkout).emit('error');
  select.value = '2';
  ui.element('tab-khata').onclick();
  ui.latest('/api/customers').respond(200, { customers: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }] });
  assert.equal(select.value, '2');
  assert.equal(ui.saved.size, 1);
});

test('Final CP4 keeps the last confirmed dashboard and audit after incomplete success replies', () => {
  const ui = browser();
  const dashboard = '/api/reports/dashboard';
  const audit = '/api/reports/gst-reconciliation';
  const summary = {
    grossRevenue: 10, totalTaxCollected: 0, totalDiscountGiven: 0, totalOrders: 1,
    activeOrdersCount: 1, pendingCount: 0, cancelledCount: 0, totalKhataReceivable: 0,
    inventory: { totalSkus: 1, outOfStockCount: 0, lowStockCount: 0 },
    reconciliationMismatchCount: 1, reconciliationTotalDelta: 1
  };
  ui.latest(dashboard).respond(200, { summary });
  ui.latest(audit).respond(200, { rows: [], totalChecked: 1, mismatchCount: 1, totalDelta: 1 });
  const cases = [
    [dashboard, 'dashboard', 'recon-alert-text', { summary: { grossRevenue: 0 } }],
    [audit, 'audit', 'recon-summary-pill', { rows: [] }]
  ];
  for (const [route, view, label, partial] of cases) {
    const confirmed = ui.element(label).textContent;
    assert.match(confirmed, /Mismatch/);
    ui.element('retry-' + view).onclick();
    ui.latest(route).respond(200, partial);
    assert.equal(ui.element('read-' + view).hidden, false);
    assert.equal(ui.element(label).textContent, confirmed);
  }
});
