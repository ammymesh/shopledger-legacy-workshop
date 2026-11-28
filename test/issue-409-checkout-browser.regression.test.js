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
          if (id === 'customer-select') this.value = '';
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
  element('order-status').value = 'completed';
  return { session, context, element, place: () => element('place').onclick(),
    posts: () => requests.filter(request => request.url === '/api/orders'), requests };
}

const keyOf = request => request.headers['idempotency-key'];

test('B1 browser suppresses rapid duplicate activation and issues a new key after success', () => {
  const ui = browser();
  ui.place();
  ui.place();
  assert.equal(ui.posts().length, 1);
  const [first] = ui.posts();
  assert.match(keyOf(first), /^[A-Za-z0-9_-]{16,128}$/);
  first.respond(201, { id: 1001, total: 105 });
  ui.context.cartQuantities[1] = 1;
  ui.place();
  assert.equal(ui.posts().length, 2);
  assert.notEqual(keyOf(ui.posts()[1]), keyOf(first));
});

test('B1 browser uncertain retry preserves the saved key and original payload across refresh', () => {
  const ui = browser();
  ui.place();
  const [first] = ui.posts();
  assert.equal(typeof first.onerror, 'function');
  first.onerror();
  const reloaded = browser(ui.session);
  reloaded.context.cartQuantities[1] = 2;
  reloaded.place();
  const [retry] = reloaded.posts();
  assert.equal(keyOf(retry), keyOf(first));
  assert.equal(retry.body, first.body);
  retry.respond(201, { id: 1001, total: 105 });
  assert.equal(reloaded.context.cartQuantities[1], 2);
});

test('B1 browser does not submit edited checkout while the saved original attempt is unresolved without consent', () => {
  const ui = browser(new Map(), () => false);
  ui.place();
  const [first] = ui.posts();
  first.respond(503, 'busy');
  ui.context.cartQuantities[1] = 2;
  ui.place();
  assert.equal(ui.posts().length, 1);
});

test('B1 browser keeps the same attempt on unrecognized 201 and resets it after definite rejection', () => {
  const ui = browser();
  ui.place();
  const [first] = ui.posts();
  first.respond(201, { unexpected: true });
  ui.place();
  assert.ok(keyOf(first));
  assert.equal(keyOf(ui.posts()[1]), keyOf(first));
  ui.posts()[1].respond(400, { error: 'Quantity invalid' });
  ui.place();
  assert.notEqual(keyOf(ui.posts()[2]), keyOf(first));
});
test('B1 replay completion preserves the customer selected for an edited cart', () => {
  const ui = browser();
  ui.element('customer-select').value = '1';
  ui.place();
  ui.posts()[0].onerror();
  ui.context.cartQuantities[1] = 2;
  ui.element('customer-select').value = '2';
  ui.place();
  ui.posts()[1].respond(201, { id: 1001, total: 105 });

  ui.requests.filter(request => request.url === '/api/customers').at(-1).respond(200, {
    customers: [{ id: 1, name: 'Original' }, { id: 2, name: 'Edited' }]
  });
  assert.equal(ui.element('customer-select').value, '2');
  assert.equal(ui.context.cartQuantities[1], 2);
});
