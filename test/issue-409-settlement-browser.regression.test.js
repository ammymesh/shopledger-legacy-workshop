const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const script = new vm.Script(fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8'));

function browser(session = new Map(), confirm = () => true) {
  const elements = new Map();
  const requests = [];
  const storage = {
    getItem: key => session.get(key) ?? null,
    setItem: (key, value) => session.set(key, String(value)),
    removeItem: key => session.delete(key)
  };
  function element(id) {
    if (!elements.has(id)) {
      elements.set(id, {
        value: '', style: {}, disabled: false,
        get innerHTML() { return this.markup || ''; },
        set innerHTML(value) {
          this.markup = value;
          if (id === 'settle-customer') this.value = '';
        }
      });
    }
    return elements.get(id);
  }
  class Xhr {
    headers = {};
    open(method, url) { this.url = url; }
    setRequestHeader(name, value) { this.headers[name.toLowerCase()] = value; }
    send(body) { this.body = body; requests.push(this); }
    respond(status, body) {
      this.status = status;
      this.responseText = JSON.stringify(body);
      this.onload();
    }
  }
  const context = vm.createContext({
    document: { getElementById: element, querySelectorAll: () => [], querySelector: element },
    window: { crypto: webcrypto, sessionStorage: storage, confirm },
    XMLHttpRequest: Xhr
  });
  script.runInContext(context);
  context.allProducts = [{ id: 1, name: 'Rice', price: 100, sellable: 10 }];
  context.cartQuantities[1] = 1;
  element('settle-customer').value = '1';
  element('settle-amount').value = '10.25';
  return { session, context, element, place: () => element('btn-record-settlement').onclick(),
    posts: () => requests.filter(request => request.url.endsWith('/settle')), requests };
}

const keyOf = request => request.headers['idempotency-key'];

const success = { ok: true, settlement: { id: 501, amount: 10.25 }, customer: { name: 'Original', balance: 89.75 } };

test('R1 browser pending duplicate is suppressed and next payment receives a fresh key', () => {
  const ui = browser();
  ui.place();
  ui.place();
  assert.equal(ui.posts().length, 1);
  const [first] = ui.posts();
  assert.match(keyOf(first), /^[a-f0-9]{32}$/);
  first.respond(201, success);
  ui.element('settle-amount').value = '10.25';
  ui.place();
  assert.notEqual(keyOf(ui.posts()[1]), keyOf(first));
});

test('R1 browser uncertain session retry preserves original payment and edited fields', () => {
  const ui = browser();
  ui.place();
  const [first] = ui.posts();
  assert.equal(typeof first.onerror, 'function');
  first.onerror();
  const recovered = browser(ui.session);
  recovered.element('settle-customer').value = '2';
  recovered.element('settle-amount').value = '25';
  recovered.element('settle-note').value = 'new';
  recovered.place();
  const [retry] = recovered.posts();
  assert.equal(retry.url, first.url);
  assert.equal(retry.body, first.body);
  assert.equal(keyOf(retry), keyOf(first));
  retry.respond(201, success);
  recovered.requests.filter(request => request.url === '/api/customers').at(-1).respond(200, {
    customers: [{ id: 1, name: 'Original' }, { id: 2, name: 'Edited' }]
  });
  assert.equal(recovered.element('settle-customer').value, '2');
  assert.equal(recovered.element('settle-amount').value, '25');
  assert.equal(recovered.element('settle-note').value, 'new');
});

test('R1 browser declining a changed retry leaves the attempt intact and sends nothing', () => {
  const ui = browser(new Map(), () => false);
  ui.place();
  ui.posts()[0].respond(503, 'unknown');
  ui.element('settle-amount').value = '99';
  ui.place();
  assert.equal(ui.posts().length, 1);
  ui.element('settle-amount').value = '10.25';
  ui.place();
  assert.ok(keyOf(ui.posts()[0]));
  assert.equal(keyOf(ui.posts()[1]), keyOf(ui.posts()[0]));
});
test('R1 settlement refresh preserves checkout selection and settlement edits made after success', () => {
  const ui = browser();
  ui.element('customer-select').value = '2';
  ui.place();
  ui.posts()[0].respond(201, success);
  ui.element('settle-customer').value = '2';
  ui.element('settle-amount').value = '12';
  ui.requests.filter(request => request.url === '/api/customers').at(-1).respond(200, {
    customers: [{ id: 1, name: 'Original' }, { id: 2, name: 'Edited' }]
  });
  assert.equal(ui.element('settle-customer').value, '2');
  assert.equal(ui.element('settle-amount').value, '12');
  assert.equal(ui.element('customer-select').value, '2');
});
test('B5 Khata table labels invalid limits and shows fractional limits without rounding up', () => {
  const ui = browser();
  ui.requests.filter(request => request.url === '/api/customers').at(-1).respond(200, {
    customers: [{ id: 1, name: 'Legacy', creditLimit: 0.009 }, { id: 2, name: 'Invalid', creditLimit: null }]
  });
  const table = ui.element('#customers-table tbody').innerHTML;
  assert.match(table, /₹0\.009/);
  assert.match(table, /Invalid limit/);
});
