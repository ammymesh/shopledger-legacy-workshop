const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const scriptPath = path.join(__dirname, '../public/js/app.js');
const script = new vm.Script(fs.readFileSync(scriptPath, 'utf8'), { filename: scriptPath });

function browser(chips = []) {
  const nodes = new Map();
  const requests = [];
  function element(id) {
    if (!nodes.has(id)) nodes.set(id, { value: '', style: {}, textContent: '', innerHTML: '' });
    return nodes.get(id);
  }
  class MockRequest {
    timeout = 0;
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader() {}
    send() { requests.push(this); }
    emit(type) { this['on' + type]?.(); }
    respond(status, body) {
      this.status = status;
      this.responseText = JSON.stringify(body);
      this.emit('load');
    }
  }
  const document = {
    getElementById: element,
    querySelector: element,
    querySelectorAll: (selector) => selector === '#promo-chips .promo-chip' ? chips : []
  };
  const session = new Map();
  const window = {
    crypto: webcrypto,
    sessionStorage: {
      getItem: key => session.get(key) ?? null,
      setItem: (key, value) => session.set(key, value),
      removeItem: key => session.delete(key)
    }
  };
  const context = vm.createContext({ document, window, XMLHttpRequest: MockRequest });
  script.runInContext(context);
  context.allProducts = [{ id: 1, name: 'Rice', price: 100, sellable: 10 }];
  return { context, element, requests };
}

function requestPreview(ui, qty) {
  ui.context.cartQuantities[1] = qty;
  ui.context.updateCartPreview();
  const request = ui.requests.at(-1);
  assert.equal(request.url, '/api/pricing/preview');
  return request;
}

function respondWithTotals(request, total) {
  request.respond(200, { totals: { subtotal: total, discount: 0, tax: 0, total } });
}

test('B2 an older preview cannot overwrite the newer total', () => {
  const ui = browser();
  const older = requestPreview(ui, 1);
  const newer = requestPreview(ui, 2);
  respondWithTotals(newer, 200);
  assert.equal(ui.element('preview-total').textContent, '₹200.00');
  respondWithTotals(older, 100);
  assert.equal(ui.element('preview-total').textContent, '₹200.00');
  assert.equal(ui.element('cart-count').textContent, '1 SKUs, 2 units');
});

test('B2 a late preview cannot repaint totals after clear cart', () => {
  const ui = browser();
  const pending = requestPreview(ui, 1);
  ui.element('clear-cart').onclick();
  assert.equal(ui.element('preview-total').textContent, '₹0.00');
  respondWithTotals(pending, 100);
  assert.equal(ui.element('preview-total').textContent, '₹0.00');
  assert.equal(ui.element('cart-count').textContent, '0 SKUs, 0 units');
});

test('R3 transport failures show feedback, release controls and preserve inputs for manual retry', () => {
  const ui = browser();
  respondWithTotals(requestPreview(ui, 1), 100);
  for (const event of ['error', 'timeout']) {
    const before = ui.requests.length;
    const preview = requestPreview(ui, 2);
    ui.element('place').onclick();
    ui.element('settle-customer').value = '1';
    ui.element('settle-amount').value = '10';
    ui.element('btn-record-settlement').onclick();
    assert.deepEqual(ui.requests.slice(before).map(request => request.url), [
      '/api/pricing/preview', '/api/orders', '/api/customers/1/settle'
    ]);
    for (const request of ui.requests.slice(before)) {
      assert.equal(request.timeout, 10000);
      request.emit(event);
    }
    assert.equal(ui.requests.length, before + 3);
    assert.equal(ui.element('preview-total').textContent, '—');
    assert.match(ui.element('coupon-feedback').textContent, /Preview unavailable/);
    assert.match(ui.element('msg').textContent, /retry the saved attempt/);
    assert.match(ui.element('khata-msg').textContent, /retry the saved attempt/);
    assert.equal(ui.element('place').disabled, false);
    assert.equal(ui.element('btn-record-settlement').disabled, false);
    assert.equal(ui.element('settle-amount').value, '10');
  }
  // A delivered HTTP error reaches the checkout feedback path in the same harness.
  ui.element('place').onclick();
  ui.requests.at(-1).respond(409, { error: 'Checkout rejected' });
  assert.equal(ui.element('msg').textContent, 'Checkout rejected');
});

test('R4 native button controls activate coupons without custom keyboard bindings', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  const markup = [...html.matchAll(/<(\w+)\b([^>]*\bclass="promo-chip"[^>]*)>/g)];
  assert.equal(markup.length, 4);
  const chips = markup.map(([, tag, attributes]) => {
    assert.equal(tag, 'button');
    assert.match(attributes, /type="button"/);
    assert.doesNotMatch(attributes, /\b(?:tabindex|contenteditable|onkey\w+)\s*=/i);
    const code = /data-code="([^"]+)"/.exec(attributes)[1];
    return { getAttribute: (name) => name === 'data-code' ? code : null };
  });
  const ui = browser(chips);
  assert.equal(ui.element('coupon').value, '');
  for (const chip of chips) {
    assert.equal(chip.onkeydown, undefined);
    assert.equal(chip.onkeyup, undefined);
    chip.onclick();
    assert.equal(ui.element('coupon').value, chip.getAttribute('data-code'));
  }
});
