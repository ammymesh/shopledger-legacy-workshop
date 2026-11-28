var allProducts = [];
var cartQuantities = {}; // productId -> qty
var activeCategory = 'all';
var customersList = [];

var REQUEST_TIMEOUT_MS = 10000;

function requestJson(method, url, body, cb, headers) {
  var finished = false;
  function finish(status, data, failure) {
    if (finished) return;
    finished = true;
    cb(status, data, failure);
  }

  try {
    var xhr = new XMLHttpRequest();
    xhr.open(method, url);
    xhr.timeout = REQUEST_TIMEOUT_MS;
    if (body !== null) xhr.setRequestHeader('Content-Type', 'application/json');
    Object.keys(headers || {}).forEach(name => xhr.setRequestHeader(name, headers[name]));
    xhr.onload = function () {
      if (finished) return;
      var data;
      try {
        data = JSON.parse(xhr.responseText);
      } catch (error) {
        finish(xhr.status, null, 'The server returned an unreadable response.');
        return;
      }
      finish(xhr.status, data, null);
    };
    xhr.onerror = function () { finish(0, null, 'Network connection failed.'); };
    xhr.ontimeout = function () { finish(0, null, 'The request timed out.'); };
    xhr.onabort = function () { finish(0, null, 'The request was interrupted.'); };
    xhr.send(body);
  } catch (error) {
    if (finished) throw error;
    finish(0, null, 'The request could not be sent.');
  }
}

function get(url, cb) {
  requestJson('GET', url, null, function (status, data, failure) {
    cb(data, status, failure);
  });
}

function post(url, data, cb) {
  requestJson('POST', url, JSON.stringify(data), cb);
}

function requestProblem(status, res, failure) {
  if (status === 503) return 'The service is busy.';
  return failure || (typeof res?.error === 'string' && res.error) || 'The server did not confirm the result.';
}

function objectRows(data) {
  return Array.isArray(data) && data.every(row => row && typeof row === 'object' && !Array.isArray(row));
}

var readGenerations = new Map();
function readView(name, url, valid, render) {
  var generation = (readGenerations.get(name) || 0) + 1;
  readGenerations.set(name, generation);
  var notice = document.getElementById('read-' + name);
  var message = document.getElementById('read-' + name + '-text');
  get(url, function (data, status, failure) {
    if (generation !== readGenerations.get(name)) return;
    if (status !== 200 || failure || !valid(data)) {
      notice.hidden = false;
      message.textContent = 'Could not load ' + name + '. Previously displayed data may be out of date. ' +
        requestProblem(status, data, failure);
      return;
    }
    render(data);
    notice.hidden = true;
  });
}

function fmtMoney(n) {
  var val = Number(n || 0);
  return '₹' + val.toFixed(2);
}

function loadDashboardSummary() {
  readView('dashboard', '/api/reports/dashboard', function (data) {
    var summary = data?.summary;
    return summary && ['grossRevenue', 'totalTaxCollected', 'totalDiscountGiven', 'totalOrders',
      'activeOrdersCount', 'pendingCount', 'cancelledCount', 'totalKhataReceivable',
      'reconciliationMismatchCount', 'reconciliationTotalDelta'].every(key => Number.isFinite(summary[key])) &&
      ['totalSkus', 'outOfStockCount', 'lowStockCount'].every(key => Number.isFinite(summary.inventory?.[key])) &&
      (summary.reconciliationUnavailableCount === undefined || Number.isFinite(summary.reconciliationUnavailableCount));
  }, function (data) {
    var s = data.summary;

    document.getElementById('kpi-revenue').textContent = fmtMoney(s.grossRevenue);
    document.getElementById('kpi-tax').textContent =
      'GST Collected: ' + fmtMoney(s.totalTaxCollected) + ' · Discounts: ' + fmtMoney(s.totalDiscountGiven);

    document.getElementById('kpi-orders').textContent = s.totalOrders + ' Orders';
    document.getElementById('kpi-orders-sub').textContent =
      s.activeOrdersCount + ' active · ' + s.pendingCount + ' pending · ' + s.cancelledCount + ' cancelled';

    document.getElementById('kpi-khata').textContent = fmtMoney(s.totalKhataReceivable);

    var inv = s.inventory || {};
    document.getElementById('kpi-stock').textContent = (inv.totalSkus || 0) + ' SKUs';
    document.getElementById('kpi-stock-sub').textContent =
      (inv.outOfStockCount || 0) + ' out of stock · ' + (inv.lowStockCount || 0) + ' low stock';

    document.getElementById('badge-orders').textContent = s.totalOrders;

    var alertBtn = document.getElementById('recon-alert-btn');
    var alertText = document.getElementById('recon-alert-text');
    var badgeAudit = document.getElementById('badge-audit');

    if (s.reconciliationMismatchCount > 0) {
      alertBtn.className = 'alert-chip';
      var differenceLabel = s.reconciliationUnavailableCount ? ' Invoice GST Differences' : ' Invoice GST Mismatches';
      alertText.textContent = s.reconciliationMismatchCount + differenceLabel + ' (Δ ' + fmtMoney(s.reconciliationTotalDelta) + ')';
      badgeAudit.className = 'tab-badge warn';
      badgeAudit.textContent = s.reconciliationMismatchCount;
      if (s.reconciliationUnavailableCount) alertText.textContent += ' · ' + s.reconciliationUnavailableCount + ' Unverified';
    } else if (s.reconciliationUnavailableCount) {
      alertBtn.className = 'alert-chip';
      alertText.textContent = s.reconciliationUnavailableCount + ' Invoices Unverified';
      badgeAudit.className = 'tab-badge warn';
      badgeAudit.textContent = s.reconciliationUnavailableCount;
    } else {
      alertBtn.className = 'alert-chip ok';
      alertText.textContent = 'Invoices & Ledger Balanced';
      badgeAudit.className = 'tab-badge ok';
      badgeAudit.textContent = 'OK';
    }
  });
}

function renderCatalogTable() {
  var search = (document.getElementById('pos-search').value || '').toLowerCase().trim();
  var html = '';

  for (var i = 0; i < allProducts.length; i++) {
    var p = allProducts[i];
    if (activeCategory !== 'all' && p.category !== activeCategory) continue;
    if (search) {
      var match = p.name.toLowerCase().indexOf(search) !== -1 ||
        String(p.sku || '').toLowerCase().indexOf(search) !== -1 ||
        String(p.hsn).indexOf(search) !== -1;
      if (!match) continue;
    }

    var sellable = p.sellable != null ? p.sellable : p.stock;
    var stockBadge = '';
    if (sellable <= 0) {
      stockBadge = '<span class="stock-pill out">Out of Stock (0)</span>';
    } else if (sellable <= 2) {
      stockBadge = '<span class="stock-pill low">' + sellable + ' Left (Low)</span>';
    } else {
      stockBadge = '<span class="stock-pill in">' + sellable + ' Available</span>';
    }

    var reservedNote = p.reserved ? '<div class="prod-cat">Physical: ' + p.stock + ' · Reserved: ' + p.reserved + '</div>' : '';
    var productId = String(p.id);
    var invalid = invalidQuantities.has(productId);
    var curQty = invalid ? '' : (cartQuantities[productId] || 0);

    html += '<tr>' +
      '<td><div><span class="sku-code">' + p.sku + '</span><span class="prod-name">' + p.name + '</span></div>' +
      '<div class="prod-cat">' + p.category + ' · per ' + (p.unit || 'unit') + '</div></td>' +
      '<td><span class="hsn-badge">HSN ' + p.hsn + '</span><span class="gst-badge">' + p.gstPercent + '% GST</span></td>' +
      '<td class="r"><strong>' + fmtMoney(p.price) + '</strong></td>' +
      '<td class="r">' + stockBadge + reservedNote + '</td>' +
      '<td class="c">' +
      '<div class="qty-stepper">' +
      '<button type="button" class="qty-btn" data-product-id="' + productId + '" onclick="stepQty(this.dataset.productId, -1)">-</button>' +
      '<input type="number" min="0" step="1" value="' + curQty + '" id="qty-' + productId + '" aria-invalid="' + invalid +
      '" data-product-id="' + productId + '" oninput="onQtyInput(this.dataset.productId, this.value, this.validity.badInput)">' +
      '<button type="button" class="qty-btn" data-product-id="' + productId + '" onclick="stepQty(this.dataset.productId, 1)">+</button>' +
      '</div>' +
      '</td>' +
      '</tr>';
  }

  if (!html) {
    html = '<tr><td colspan="5" class="c" style="padding:24px;color:#64748b">No products match the current filter.</td></tr>';
  }

  document.querySelector('#products tbody').innerHTML = html;
}

var invalidQuantities = new Set();
var previewGeneration = 0;

function setCartQuantity(productId, quantity, valid) {
  productId = String(productId);
  if (!valid) invalidQuantities.add(productId);
  else {
    invalidQuantities.delete(productId);
    if (quantity === 0) delete cartQuantities[productId];
    else cartQuantities[productId] = quantity;
  }
  var input = document.getElementById('qty-' + productId);
  if (input) input.setAttribute?.('aria-invalid', valid ? 'false' : 'true');
  updateCartPreview();
}

window.stepQty = function (productId, delta) {
  productId = String(productId);
  var current = invalidQuantities.has(productId) ? 0 : (cartQuantities[productId] || 0);
  var next = Math.max(0, current + delta);
  var valid = Number.isSafeInteger(next);
  var input = document.getElementById('qty-' + productId);
  if (input && valid) input.value = next;
  setCartQuantity(productId, next, valid);
};

window.onQtyInput = function (productId, rawVal, badInput) {
  var text = String(rawVal).trim();
  var value = Number(text);
  setCartQuantity(productId, value, !badInput && (text === '' || /^[0-9]+$/.test(text)) && Number.isSafeInteger(value));
};

function getSelectedCartItems() {
  var items = [];
  for (var i = 0; i < allProducts.length; i++) {
    var p = allProducts[i];
    var q = cartQuantities[p.id];
    if (Number.isSafeInteger(q) && q > 0) {
      items.push({
        id: p.id,
        name: p.name,
        price: p.price,
        qty: q
      });
    }
  }
  return items;
}

function updateCartPreview() {
  var generation = ++previewGeneration;
  var items = getSelectedCartItems();
  var countEl = document.getElementById('cart-count');
  var listEl = document.getElementById('cart-items-list');
  var feedbackEl = document.getElementById('coupon-feedback');
  var couponCode = document.getElementById('coupon').value;
  var retry = document.getElementById('retry-preview');
  retry.hidden = true;

  var totalUnits = 0;
  for (var i = 0; i < items.length; i++) {
    totalUnits += items[i].qty;
  }
  countEl.textContent = items.length + ' SKUs, ' + totalUnits + ' units';

  function clearTotals() {
    for (var field of ['subtotal', 'discount', 'tax', 'total']) {
      document.getElementById('preview-' + field).textContent = '—';
    }
  }

  if (invalidQuantities.size) {
    clearTotals();
    countEl.textContent = 'Invalid quantity';
    listEl.className = 'cart-items-empty';
    listEl.textContent = 'Correct the quantity to update this cart.';
    feedbackEl.className = 'field-hint err';
    feedbackEl.textContent = 'Enter a whole, safe quantity. Use zero or clear the field to remove a line.';
    return;
  }

  if (!items.length) {
    listEl.className = 'cart-items-empty';
    listEl.innerHTML = 'No items selected yet. Adjust quantities in the catalog table.';
    document.getElementById('preview-subtotal').textContent = '₹0.00';
    document.getElementById('preview-discount').textContent = '-₹0.00';
    document.getElementById('preview-tax').textContent = '₹0.00';
    document.getElementById('preview-total').textContent = '₹0.00';
    feedbackEl.textContent = '';
    return;
  }

  var miniHtml = '';
  for (var j = 0; j < items.length; j++) {
    var it = items[j];
    miniHtml += '<div class="cart-mini-item">' +
      '<span>' + it.name + ' &times; ' + it.qty + '</span>' +
      '<strong>' + fmtMoney(it.price * it.qty) + '</strong>' +
      '</div>';
  }
  listEl.className = '';
  listEl.innerHTML = miniHtml;

  clearTotals();
  feedbackEl.className = 'field-hint';
  feedbackEl.textContent = 'Updating estimate…';
  post('/api/pricing/preview', { items: items, coupon: couponCode }, function (status, res, failure) {
    if (generation !== previewGeneration) return;
    var t = res?.totals;
    if (status !== 200 || failure || !t || !['subtotal', 'discount', 'tax', 'total'].every(field => Number.isFinite(t[field]))) {
      feedbackEl.className = 'field-hint err';
      feedbackEl.textContent = 'Preview unavailable. ' + requestProblem(status, res, failure);
      retry.hidden = false;
      return;
    }
    document.getElementById('preview-subtotal').textContent = fmtMoney(t.subtotal);
    document.getElementById('preview-discount').textContent = '-' + fmtMoney(t.discount);
    document.getElementById('preview-tax').textContent = fmtMoney(t.tax);
    document.getElementById('preview-total').textContent = fmtMoney(t.total);

    if (couponCode && res.couponStatus) {
      if (res.couponStatus.valid) {
        feedbackEl.className = 'field-hint ok';
        feedbackEl.textContent = 'Promo applied: saved ' + fmtMoney(t.discount);
      } else {
        feedbackEl.className = 'field-hint err';
        feedbackEl.textContent = res.couponStatus.error;
      }
    } else {
      feedbackEl.textContent = '';
    }
  });
}

function loadProducts() {
  readView('products', '/api/products', data => objectRows(data) &&
    data.every(product => typeof product.name === 'string' && typeof product.sku === 'string' &&
      (typeof product.id === 'number' || (typeof product.id === 'string' && /^[0-9]+$/.test(product.id))) &&
      Number.isSafeInteger(Number(product.id)) && Number(product.id) > 0 && product.price != null && Number.isFinite(Number(product.price))),
  function (data) {
    allProducts = data;
    renderCatalogTable();
    renderInventoryAuditTable();
  });
}

function loadCustomersDropdown() {
  readView('customers', '/api/customers', data => objectRows(data?.customers) &&
    (data.settlements == null || objectRows(data.settlements)), function (data) {
    customersList = data.customers;

    var posSelect = document.getElementById('customer-select');
    var settleSelect = document.getElementById('settle-customer');
    var selectedCheckoutCustomer = posSelect.value;
    var selectedSettlementCustomer = settleSelect.value;

    var posOpts = '<option value="">-- Walk-in / Custom Name --</option>';
    var settleOpts = '';

    for (var i = 0; i < customersList.length; i++) {
      var c = customersList[i];
      posOpts += '<option value="' + c.id + '">' + c.name + ' (' + c.type + ' · Due: ' + fmtMoney(c.balance) + ')</option>';
      settleOpts += '<option value="' + c.id + '">' + c.name + ' (Due: ' + fmtMoney(c.balance) + ')</option>';
    }

    posSelect.innerHTML = posOpts;
    if (selectedCheckoutCustomer && customersList.some(c => String(c.id) === selectedCheckoutCustomer)) {
      posSelect.value = selectedCheckoutCustomer;
    }
    settleSelect.innerHTML = settleOpts;
    if (selectedSettlementCustomer && customersList.some(c => String(c.id) === selectedSettlementCustomer)) {
      settleSelect.value = selectedSettlementCustomer;
    }

    renderKhataTable(data.customers, data.settlements || []);
  });
}

var orderActionsPending = new Set();

function loadOrders() {
  var search = document.getElementById('orders-search').value || '';
  var status = document.getElementById('orders-status').value || 'all';
  var from = document.getElementById('orders-from').value || '';
  var to = document.getElementById('orders-to').value || '';

  var qs = '?status=' + encodeURIComponent(status) +
    '&search=' + encodeURIComponent(search) +
    '&from=' + encodeURIComponent(from) +
    '&to=' + encodeURIComponent(to);

  readView('orders', '/api/orders' + qs, data => objectRows(data) &&
    data.every(order => (order.items == null || objectRows(order.items)) &&
      (order.paymentMode == null || typeof order.paymentMode === 'string')),
  function (data) {
    var html = '';
    for (var i = 0; i < data.length; i++) {
      var o = data[i];
      var itemSummary = (o.items || []).map(function (it) {
        return it.name + ' (' + it.qty + ')';
      }).join(', ');

      var st = o.status || 'completed';
      var dispatchId = Number(o.id);
      var dispatchBtn = st === 'pending' && Number.isSafeInteger(dispatchId) && dispatchId > 0
        ? ' <button type="button" class="btn btn-ghost" id="dispatch-order-' + dispatchId +
          '" aria-label="Dispatch order #' + dispatchId + '" onclick="dispatchOrder(' + dispatchId + ')"' +
          (orderActionsPending.has(dispatchId) ? ' disabled' : '') + '>Dispatch</button>'
        : '';
      var cancelBtn = st !== 'cancelled' && Number.isSafeInteger(dispatchId) && dispatchId > 0
        ? ' <button type="button" class="btn btn-danger-outline" id="cancel-order-' + dispatchId +
          '" onclick="cancelOrder(' + dispatchId + ')"' +
          (orderActionsPending.has(dispatchId) ? ' disabled' : '') + '>Cancel</button>'
        : '';

      html += '<tr>' +
        '<td><strong>#' + o.id + '</strong></td>' +
        '<td>' + o.date + '</td>' +
        '<td><strong>' + (o.customer || 'Walk-in') + '</strong></td>' +
        '<td style="max-width:260px;font-size:12px;color:#475569">' + itemSummary + '</td>' +
        '<td><span class="sku-code">' + (o.paymentMode || 'cash').toUpperCase() + '</span></td>' +
        '<td>' + (o.coupon ? '<span class="gst-badge">' + o.coupon + '</span>' : '<span style="color:#94a3b8">-</span>') + '</td>' +
        '<td class="r">' + fmtMoney(o.subtotal) + '</td>' +
        '<td class="r" style="color:#15803d">' + (o.discount ? '-' + fmtMoney(o.discount) : '₹0.00') + '</td>' +
        '<td class="r">' + fmtMoney(o.tax) + '</td>' +
        '<td class="r"><strong>' + fmtMoney(o.total) + '</strong></td>' +
        '<td><span class="status-pill ' + st + '">' + st + '</span></td>' +
        '<td class="r" style="white-space:nowrap">' +
        '<a class="btn-link" href="/orders/' + o.id + '/invoice" target="_blank">Invoice &nearr;</a>' +
        dispatchBtn + cancelBtn +
        '</td>' +
        '</tr>';
    }

    if (!html) {
      html = '<tr><td colspan="12" class="c" style="padding:24px;color:#64748b">No orders match the selected criteria.</td></tr>';
    }

    document.querySelector('#orders tbody').innerHTML = html;
  });
}

function setOrderActionPending(orderId, pending) {
  if (pending) orderActionsPending.add(orderId);
  else orderActionsPending.delete(orderId);
  for (var action of ['dispatch', 'cancel']) {
    var button = document.getElementById(action + '-order-' + orderId);
    if (button) button.disabled = pending;
  }
}

function performOrderAction(orderId, action) {
  if (orderActionsPending.has(orderId)) return;
  setOrderActionPending(orderId, true);
  var isDispatch = action === 'dispatch';
  var msgEl = document.getElementById('orders-action-msg');
  msgEl.className = '';
  msgEl.textContent = '';
  var body = isDispatch ? {} : { reason: 'Cancelled from Order Register' };
  post('/api/orders/' + orderId + '/' + action, body, function (status, res, failure) {
    setOrderActionPending(orderId, false);
    var order = isDispatch ? res?.order : res;
    var expected = isDispatch ? 'completed' : 'cancelled';
    if (status === 200 && !failure && order?.status === expected && Number(order.id) === orderId &&
        (!isDispatch || typeof res.dispatched === 'boolean')) {
      msgEl.className = 'ok';
      msgEl.textContent = 'Order #' + orderId + (isDispatch
        ? (res.dispatched ? ' dispatched.' : ' is already completed.')
        : ' cancelled.');
      refreshOrderViews(isDispatch);
      return;
    }

    msgEl.className = 'err';
    var confirmed = !failure && [400, 404, 409].includes(status) && typeof res?.error === 'string';
    var problem = requestProblem(status, res, failure);
    msgEl.textContent = confirmed ? problem : problem + ' Outcome not confirmed. Refresh the register or retry safely.';
    if (!confirmed || (!isDispatch && /already cancelled/i.test(problem))) refreshOrderViews(isDispatch);
  });
}

function refreshOrderViews(isDispatch) {
  loadOrders();
  loadDashboardSummary();
  if (!isDispatch) {
    loadProducts();
    loadCustomersDropdown();
    loadGstReconciliation();
  }
}

window.dispatchOrder = function (orderId) { performOrderAction(orderId, 'dispatch'); };
window.cancelOrder = function (orderId) { performOrderAction(orderId, 'cancel'); };

function formatCreditLimit(limit) {
  if (!Number.isFinite(limit)) return 'Invalid limit';
  return Number(limit.toFixed(2)) === limit ? fmtMoney(limit) : '₹' + limit;
}

function renderKhataTable(customers, settlements) {
  var html = '';
  for (var i = 0; i < customers.length; i++) {
    var c = customers[i];
    var balColor = c.balance > 0 ? '#b91c1c' : '#15803d';
    html += '<tr>' +
      '<td><strong>' + c.name + '</strong><div class="prod-cat">' + c.phone + '</div></td>' +
      '<td><span class="sku-code">' + c.type + '</span>' +
      (c.gstin ? '<div class="prod-cat">' + c.gstin + '</div>' : '') + '</td>' +
      '<td class="r">' + formatCreditLimit(c.creditLimit) + '</td>' +
      '<td class="r">' + fmtMoney(c.openingBalance) + '</td>' +
      '<td class="r">' + fmtMoney(c.totalBilled) + '</td>' +
      '<td class="r">' + String(c.totalSettled) + '</td>' +
      '<td class="r"><strong style="color:' + balColor + '">' + fmtMoney(c.balance) + '</strong></td>' +
      '<td class="r"><button type="button" class="btn btn-ghost btn-sm" onclick="prefillSettlement(' + c.id + ')">Settle</button></td>' +
      '</tr>';
  }
  document.querySelector('#customers-table tbody').innerHTML = html;

  var feedHtml = '';
  for (var j = 0; j < settlements.length; j++) {
    var s = settlements[j];
    feedHtml += '<div class="settlement-card">' +
      '<div class="settlement-card-top"><span>' + s.customerName + '</span><span style="color:#15803d">+' + fmtMoney(s.amount) + '</span></div>' +
      '<div class="settlement-card-sub">' + s.date + ' · ' + String(s.mode).toUpperCase() + ' · ' + (s.note || '') + '</div>' +
      '</div>';
  }
  document.getElementById('settlements-list').innerHTML = feedHtml || '<div class="prod-cat">No settlements logged yet.</div>';
}

window.prefillSettlement = function (customerId) {
  document.getElementById('settle-customer').value = String(customerId);
  document.getElementById('settle-amount').focus();
};

function renderInventoryAuditTable() {
  var html = '';
  for (var i = 0; i < allProducts.length; i++) {
    var p = allProducts[i];
    var sellable = p.sellable != null ? p.sellable : p.stock;
    var health = '<span class="stock-pill in">Healthy</span>';
    if (sellable === 0) {
      health = '<span class="stock-pill out">Depleted</span>';
    } else if (sellable <= 2) {
      health = '<span class="stock-pill low">Critical (1-2 Left)</span>';
    } else if (sellable <= p.reorderLevel) {
      health = '<span class="stock-pill low">Below Reorder (' + p.reorderLevel + ')</span>';
    }

    html += '<tr>' +
      '<td><span class="sku-code">' + p.sku + '</span></td>' +
      '<td><strong>' + p.name + '</strong></td>' +
      '<td>' + p.category + '</td>' +
      '<td><span class="hsn-badge">' + p.hsn + '</span></td>' +
      '<td class="r">' + p.gstPercent + '%</td>' +
      '<td class="r">' + fmtMoney(p.price) + '</td>' +
      '<td class="r">' + p.stock + '</td>' +
      '<td class="r">' + (p.reserved || 0) + '</td>' +
      '<td class="r"><strong>' + sellable + '</strong></td>' +
      '<td>' + health + '</td>' +
      '</tr>';
  }
  document.querySelector('#inventory-audit-table tbody').innerHTML = html;
}

function loadGstReconciliation() {
  readView('audit', '/api/reports/gst-reconciliation', data =>
    objectRows(data?.rows) && Number.isFinite(data.totalChecked) && Number.isFinite(data.mismatchCount) &&
    Number.isFinite(data.totalDelta) && (data.unavailableCount === undefined || Number.isFinite(data.unavailableCount)),
  function (data) {
    var pill = document.getElementById('recon-summary-pill');
    var unavailable = data.unavailableCount || 0;
    if (unavailable > 0) {
      pill.className = 'status-pill pending';
      pill.textContent = unavailable + ' Unverified · ' + data.mismatchCount + ' Differences';
    } else if (data.mismatchCount > 0) {
      pill.className = 'status-pill cancelled';
      pill.textContent = data.mismatchCount + ' of ' + data.totalChecked + ' Orders Mismatched (Δ ' + fmtMoney(data.totalDelta) + ')';
    } else {
      pill.className = 'status-pill completed';
      pill.textContent = 'All ' + data.totalChecked + ' Active Invoices Balanced';
    }

    function auditAmount(value, sign) {
      return value == null ? 'Unavailable' : (sign || '') + fmtMoney(value);
    }
    var html = '';
    for (var i = 0; i < data.rows.length; i++) {
      var r = data.rows[i];
      var badge = r.verification === 'unavailable'
        ? '<span class="status-pill pending">' + (r.matched === false ? 'Estimated difference' : 'Unverified') + '</span>'
        : r.matched
          ? '<span class="status-pill completed">Matched</span>'
          : '<span class="status-pill cancelled">Mismatch</span>';

      var deltaStr = r.delta == null ? 'Unavailable' : (r.delta > 0 ? '+' : '') + fmtMoney(r.delta);
      var deltaStyle = r.matched ? 'color:#15803d' : 'color:#b91c1c;font-weight:700';

      html += '<tr>' +
        '<td><a class="btn-link" href="/orders/' + r.orderId + '/invoice" target="_blank">#' + r.orderId + ' &nearr;</a></td>' +
        '<td>' + r.date + '</td>' +
        '<td>' + r.customer + '</td>' +
        '<td>' + (r.coupon ? '<span class="gst-badge">' + r.coupon + '</span>' : '-') + '</td>' +
        '<td class="r">' + auditAmount(r.ledgerSubtotal) + '</td>' +
        '<td class="r">' + auditAmount(r.ledgerDiscount, '-') + '</td>' +
        '<td class="r">' + auditAmount(r.ledgerTax) + '</td>' +
        '<td class="r"><strong>' + auditAmount(r.ledgerTotal) + '</strong></td>' +
        '<td class="r">' + auditAmount(r.invoiceDiscount, '-') + '</td>' +
        '<td class="r">' + auditAmount(r.invoiceTax) + '</td>' +
        '<td class="r"><strong>' + auditAmount(r.invoiceTotal) + '</strong></td>' +
        '<td class="r" style="' + deltaStyle + '">' + deltaStr + '</td>' +
        '<td>' + badge + '</td>' +
        '</tr>';
    }
    document.querySelector('#recon-table tbody').innerHTML = html;
  });
}

function showTab(which) {
  var tabs = ['new', 'orders', 'khata', 'audit'];
  for (var i = 0; i < tabs.length; i++) {
    var t = tabs[i];
    document.getElementById('view-' + t).style.display = (t === which) ? '' : 'none';
    document.getElementById('tab-' + t).className = (t === which) ? 'tab-link active' : 'tab-link';
  }
  if (which === 'orders') loadOrders();
  if (which === 'khata') loadCustomersDropdown();
  if (which === 'audit') {
    loadGstReconciliation();
    renderInventoryAuditTable();
  }
}

// Event bindings
document.getElementById('tab-new').onclick = function () { showTab('new'); return false; };
document.getElementById('tab-orders').onclick = function () { showTab('orders'); return false; };
document.getElementById('tab-khata').onclick = function () { showTab('khata'); return false; };
document.getElementById('tab-audit').onclick = function () { showTab('audit'); return false; };
document.getElementById('recon-alert-btn').onclick = function () { showTab('audit'); };

document.getElementById('pos-search').oninput = function () {
  renderCatalogTable();
};

var catButtons = document.querySelectorAll('#pos-categories .cat-pill');
for (var cIdx = 0; cIdx < catButtons.length; cIdx++) {
  catButtons[cIdx].onclick = function () {
    activeCategory = this.getAttribute('data-cat');
    for (var j = 0; j < catButtons.length; j++) {
      catButtons[j].className = 'cat-pill';
    }
    this.className = 'cat-pill active';
    renderCatalogTable();
  };
}

var promoChips = document.querySelectorAll('#promo-chips .promo-chip');
for (var pIdx = 0; pIdx < promoChips.length; pIdx++) {
  promoChips[pIdx].onclick = function () {
    document.getElementById('coupon').value = this.getAttribute('data-code');
    updateCartPreview();
  };
}

document.getElementById('coupon').oninput = function () {
  updateCartPreview();
};

document.getElementById('customer-select').onchange = function () {
  var val = this.value;
  var walkinGroup = document.getElementById('walkin-name-group');
  if (val) {
    walkinGroup.style.display = 'none';
  } else {
    walkinGroup.style.display = '';
  }
};

document.getElementById('clear-cart').onclick = function () {
  cartQuantities = {};
  invalidQuantities.clear();
  document.getElementById('coupon').value = '';
  document.getElementById('customer').value = '';
  document.getElementById('customer-select').value = '';
  document.getElementById('walkin-name-group').style.display = '';
  document.getElementById('msg').className = '';
  document.getElementById('msg').innerHTML = '';
  renderCatalogTable();
  updateCartPreview();
};

function checkoutPayload() {
  var customerId = document.getElementById('customer-select').value;
  return {
    items: getSelectedCartItems(),
    customerId: customerId ? Number(customerId) : null,
    customer: document.getElementById('customer').value,
    paymentMode: document.getElementById('payment-mode').value,
    status: document.getElementById('order-status').value,
    coupon: document.getElementById('coupon').value
  };
}

var checkoutPending = false;
var checkoutStorageKey = 'shopledger.checkout-attempt';

document.getElementById('place').onclick = function () {
  if (checkoutPending) return;

  var place = document.getElementById('place');
  var msg = document.getElementById('msg');
  var payload = checkoutPayload();
  var body = JSON.stringify(payload);
  var attempt;
  try {
    var saved = window.sessionStorage.getItem(checkoutStorageKey);
    if (saved !== null) {
      attempt = JSON.parse(saved);
      if (!attempt || !/^[a-f0-9]{32}$/.test(attempt.key) || typeof attempt.body !== 'string') {
        throw new Error('Invalid saved checkout attempt');
      }
      if ((invalidQuantities.size || attempt.body !== body) && !window.confirm(
        'The previous checkout is unresolved. Retry its original details? Your edited cart will stay available.'
      )) return;
    } else {
      if (invalidQuantities.size) {
        msg.className = 'err';
        msg.textContent = 'Correct invalid quantities before placing the order.';
        return;
      }
      if (!payload.items.length) {
        msg.className = 'err';
        msg.innerHTML = 'Pick at least one item from the catalog';
        return;
      }
      var random = window.crypto.getRandomValues(new Uint8Array(16));
      var key = Array.from(random, byte => byte.toString(16).padStart(2, '0')).join('');
      attempt = { key: key, body: body };
      window.sessionStorage.setItem(checkoutStorageKey, JSON.stringify(attempt));
    }
  } catch (error) {
    msg.className = 'err';
    msg.innerHTML = 'Could not save or recover the checkout attempt. Check the order history before trying again.';
    return;
  }

  checkoutPending = true;
  place.disabled = true;
  msg.className = '';
  msg.textContent = '';
  requestJson('POST', '/api/orders', attempt.body, function (status, res, failure) {
    checkoutPending = false;
    place.disabled = false;
    var success = !failure && status === 201 && res && Number.isSafeInteger(res.id) && Number.isFinite(res.total);
    var rejected = !failure && (status === 400 || status === 409) &&
      res && typeof res.error === 'string' && res.code !== 'IDEMPOTENCY_CONFLICT';
    if (success || rejected) {
      try {
        window.sessionStorage.removeItem(checkoutStorageKey);
      } catch (error) {
        msg.className = 'err';
        msg.innerHTML = 'Could not clear the saved checkout attempt. Check the order history before trying again.';
        return;
      }
    }

    if (success) {
      var edited = invalidQuantities.size > 0 || JSON.stringify(checkoutPayload()) !== attempt.body;
      if (!edited) {
        cartQuantities = {};
        document.getElementById('customer-select').value = '';
        document.getElementById('walkin-name-group').style.display = '';
        renderCatalogTable();
      }
      msg.className = 'ok';
      msg.innerHTML = '<strong>Order #' + res.id + ' placed!</strong> Ledger Total: ' + fmtMoney(res.total) +
        ' &middot; <a href="/orders/' + res.id + '/invoice" target="_blank">Open GST Invoice &nearr;</a>';
      loadProducts();
      updateCartPreview();
      loadDashboardSummary();
      loadCustomersDropdown();
    } else {
      msg.className = 'err';
      msg.textContent = rejected ? res.error : requestProblem(status, res, failure) +
        (res?.code === 'IDEMPOTENCY_CONFLICT' ? ' Check the order history. The original attempt is still saved.'
          : ' Outcome not confirmed. Use Place Order to retry the saved attempt.');
    }
  }, { 'Idempotency-Key': attempt.key });
};

document.getElementById('btn-filter-orders').onclick = function () {
  loadOrders();
};

document.getElementById('btn-reset-orders').onclick = function () {
  document.getElementById('orders-search').value = '';
  document.getElementById('orders-status').value = 'all';
  document.getElementById('orders-from').value = '';
  document.getElementById('orders-to').value = '';
  loadOrders();
};

function settlementPayload() {
  return JSON.stringify({
    customerId: document.getElementById('settle-customer').value,
    amount: document.getElementById('settle-amount').value,
    mode: document.getElementById('settle-mode').value,
    note: document.getElementById('settle-note').value
  });
}

var settlementPending = false;
var settlementStorageKey = 'shopledger.settlement-attempt';

document.getElementById('btn-record-settlement').onclick = function () {
  if (settlementPending) return;

  var button = document.getElementById('btn-record-settlement');
  var khataMsg = document.getElementById('khata-msg');
  var current = settlementPayload();
  var attempt;
  var details;
  try {
    var saved = window.sessionStorage.getItem(settlementStorageKey);
    if (saved !== null) {
      attempt = JSON.parse(saved);
      if (!attempt || !/^[a-f0-9]{32}$/.test(attempt.key) || typeof attempt.body !== 'string') {
        throw new Error('Invalid saved settlement attempt');
      }
      if (attempt.body !== current && !window.confirm(
        'The previous payment is unresolved. Retry its original details? Your edited fields will stay available.'
      )) return;
    } else {
      var random = window.crypto.getRandomValues(new Uint8Array(16));
      var key = Array.from(random, byte => byte.toString(16).padStart(2, '0')).join('');
      attempt = { key: key, body: current };
    }
    details = JSON.parse(attempt.body);
    if (!details.customerId) {
      khataMsg.className = 'err';
      khataMsg.textContent = 'Select a customer before recording a payment.';
      return;
    }
    if (saved === null) window.sessionStorage.setItem(settlementStorageKey, JSON.stringify(attempt));
  } catch (error) {
    khataMsg.className = 'err';
    khataMsg.textContent = 'Could not save or recover the payment attempt. Check recent receipts before trying again.';
    return;
  }

  settlementPending = true;
  button.disabled = true;
  khataMsg.className = '';
  khataMsg.textContent = '';
  var body = JSON.stringify({ amount: details.amount, mode: details.mode, note: details.note });
  requestJson('POST', '/api/customers/' + encodeURIComponent(details.customerId) + '/settle', body,
    function (status, res, failure) {
    settlementPending = false;
    button.disabled = false;
    var success = !failure && status === 201 && res?.ok === true &&
      Number.isSafeInteger(res.settlement?.id) && Number.isFinite(res.customer?.balance);
    var rejected = !failure && status === 400 && typeof res?.error === 'string';
    if (success || rejected) {
      try {
        window.sessionStorage.removeItem(settlementStorageKey);
      } catch (error) {
        khataMsg.className = 'err';
        khataMsg.textContent = 'Could not clear the saved payment attempt. Check recent receipts before trying again.';
        return;
      }
    }
    if (success) {
      var edited = settlementPayload() !== attempt.body;
      khataMsg.className = 'ok';
      khataMsg.textContent = 'Recorded settlement for ' + res.customer.name + '. Updated balance: ' + fmtMoney(res.customer.balance);
      if (!edited) {
        document.getElementById('settle-amount').value = '';
        document.getElementById('settle-note').value = '';
      }
      loadCustomersDropdown();
      loadDashboardSummary();
    } else {
      khataMsg.className = 'err';
      khataMsg.textContent = rejected ? res.error : requestProblem(status, res, failure) +
        (res?.code === 'IDEMPOTENCY_CONFLICT' ? ' Check recent receipts. The original payment attempt is still saved.'
          : ' Outcome not confirmed. Use Record Payment to retry the saved attempt.');
    }
  }, { 'Idempotency-Key': attempt.key });
};

document.getElementById('retry-products').onclick = loadProducts;
document.getElementById('retry-customers').onclick = loadCustomersDropdown;
document.getElementById('retry-orders').onclick = loadOrders;
document.getElementById('retry-dashboard').onclick = loadDashboardSummary;
document.getElementById('retry-audit').onclick = loadGstReconciliation;
document.getElementById('retry-preview').onclick = updateCartPreview;

// Initial boot
loadProducts();
loadCustomersDropdown();
loadDashboardSummary();
loadGstReconciliation();
