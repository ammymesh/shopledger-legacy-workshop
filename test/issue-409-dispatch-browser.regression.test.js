const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const appScript = new vm.Script(fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8'));

function browser() {
  const requests = [];
  const elements = new Map();
  const document = {
    getElementById: element,
    querySelector: element,
    querySelectorAll: () => []
  };
  function element(id) {
    if (!elements.has(id)) elements.set(id, { value: '', textContent: '', innerHTML: '', style: {}, disabled: false });
    return elements.get(id);
  }
  class Request {
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader() {}
    send() { requests.push(this); }
    respond(status, body) {
      this.status = status;
      this.responseText = JSON.stringify(body);
      this.onload();
    }
  }
  const window = {};
  const context = vm.createContext({ document, window, XMLHttpRequest: Request });
  appScript.runInContext(context);
  const latest = prefix => requests.filter(request => request.url.startsWith(prefix)).at(-1);
  function register(orders) {
    context.loadOrders();
    latest('/api/orders?').respond(200, orders);
    return element('#orders tbody').innerHTML;
  }
  return { element, window, requests, latest, register };
}

test('R2 register renders native dispatch only for pending rows and preserves invoice and cancel', () => {
  const ui = browser();
  const html = ui.register([{ id: 1, status: 'pending' }, { id: 2, status: 'completed' }, { id: 3, status: 'cancelled' }]);
  assert.match(html, /<button[^>]*type="button"[^>]*dispatchOrder\(1\)[^>]*>[^<]*Dispatch[^<]*<\/button>/);
  assert.doesNotMatch(html, /dispatchOrder\([23]\)/);
  assert.equal((html.match(/\/invoice/g) || []).length, 3);
  assert.match(html, /cancelOrder\(1\)/);
  assert.match(html, /cancelOrder\(2\)/);
  assert.doesNotMatch(html, /cancelOrder\(3\)/);
});

test('R2 duplicate activation is suppressed and success refreshes the register using current filters', () => {
  const ui = browser();
  ui.element('orders-status').value = 'pending';
  ui.element('orders-search').value = 'Sale & customer';
  ui.register([{ id: 1, status: 'pending' }]);
  assert.equal(typeof ui.window.dispatchOrder, 'function');
  ui.window.dispatchOrder(1);
  ui.window.dispatchOrder(1);
  assert.equal(ui.requests.filter(request => request.url === '/api/orders/1/dispatch').length, 1);
  assert.equal(ui.element('dispatch-order-1').disabled, true);
  const start = ui.requests.length;
  ui.latest('/api/orders/1/dispatch').respond(200, { order: { id: 1, status: 'completed' }, dispatched: true });
  assert.equal(ui.element('orders-action-msg').className, 'ok');
  assert.ok(ui.requests.slice(start).some(request => request.url.includes('status=pending&search=Sale%20%26%20customer')));
  assert.ok(ui.requests.slice(start).some(request => request.url === '/api/reports/dashboard'));
  ui.latest('/api/orders?').respond(200, []);
  assert.doesNotMatch(ui.element('#orders tbody').innerHTML, /dispatchOrder/);
});

test('R2 delivered failure and malformed success leave displayed status unchanged and allow a retry', () => {
  const ui = browser();
  const pendingHtml = ui.register([{ id: 1, status: 'pending' }]);
  assert.equal(typeof ui.window.dispatchOrder, 'function');
  for (const [status, body] of [[409, { error: 'Order is cancelled' }], [200, { order: { id: 1, status: 'pending' } }]]) {
    ui.window.dispatchOrder(1);
    ui.latest('/api/orders/1/dispatch').respond(status, body);
    assert.equal(ui.element('orders-action-msg').className, 'err');
    assert.equal(ui.element('#orders tbody').innerHTML, pendingHtml);
    assert.equal(ui.element('dispatch-order-1').disabled, false);
  }
  ui.window.dispatchOrder(1);
  ui.latest('/api/orders/1/dispatch').respond(200, { order: { id: 1, status: 'completed' }, dispatched: false });
  assert.match(ui.element('orders-action-msg').textContent, /already completed/i);
});
test('R2 an older register response cannot restore a pending row after confirmed dispatch', () => {
  const ui = browser();
  ui.register([{ id: 1, status: 'pending' }]);
  ui.element('btn-filter-orders').onclick();
  const older = ui.latest('/api/orders?');
  ui.window.dispatchOrder(1);
  ui.latest('/api/orders/1/dispatch').respond(200, { order: { id: 1, status: 'completed' }, dispatched: true });
  ui.latest('/api/orders?').respond(200, [{ id: 1, status: 'completed' }]);
  older.respond(200, [{ id: 1, status: 'pending' }]);
  assert.match(ui.element('#orders tbody').innerHTML, /status-pill completed/);
  assert.doesNotMatch(ui.element('#orders tbody').innerHTML, /dispatchOrder/);
});
