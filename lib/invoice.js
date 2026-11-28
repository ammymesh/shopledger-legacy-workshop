var config = require('../config');
var pricing = require('./pricing');
var tax = require('./tax');
var { maxPaisa } = require('./pricing-money');

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function amount(value) {
  if (typeof value === 'string' && /^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/.test(value.trim())) value = Number(value);
  return Number.isFinite(value) && value >= 0 && value <= maxPaisa / 100 ? value : null;
}

function money(value) {
  if (value === null) return 'Unavailable';
  var displayed = value.toFixed(2);
  return '₹' + (Number(displayed) === value ? displayed : value);
}

var lineAmounts = ['gross', 'discount', 'taxable', 'tax', 'net'];
var headerAmounts = ['subtotal', 'discount', 'tax', 'total'];

function itemsFor(order) {
  return Array.isArray(order.items) ? order.items : [];
}

function recordedLine(order, item, index) {
  var lines = order.billing?.version === 1 && order.billing.lines;
  var line = Array.isArray(lines) ? lines[index] : null;
  return line && item.id != null && line.id === item.id ? line : null;
}

exports.computeInvoiceFigures = function (order) {
  var taxAmount = amount(order.tax);
  var split = taxAmount === null ? { cgst: null, sgst: null } : tax.splitCgstSgst(taxAmount);
  var rows = itemsFor(order).map(function (item, index) {
    var it = item || {};
    var line = recordedLine(order, it, index);
    var rate = tax.explicitRate(line?.gstRate) ?? tax.explicitRate(it.gstRate);
    return {
      name: it.name,
      sku: it.sku || '-',
      hsn: it.hsn || '-',
      qty: it.qty,
      price: amount(it.price),
      gstPercent: rate === null ? null : tax.ratePercent(rate),
      line: amount(line?.gross),
      discount: amount(line?.discount),
      taxable: amount(line?.taxable),
      lineTax: amount(line?.tax),
      net: amount(line?.net)
    };
  });
  return {
    subtotal: amount(order.subtotal),
    discount: amount(order.discount),
    tax: taxAmount,
    cgst: split.cgst,
    sgst: split.sgst,
    total: amount(order.total),
    rows: rows
  };
};

function validSaleItems(items) {
  return items.length > 0 && items.every(it =>
    it && it.id != null && Number.isSafeInteger(it.qty) && it.qty > 0 &&
    amount(it.price) !== null && typeof it.gstRate === 'number' && it.gstRate >= 0 && it.gstRate <= 1);
}

function validCoupon(rule) {
  if (rule === null) return true;
  return rule && typeof rule.code === 'string' && rule.code && ['flat', 'percent'].includes(rule.type) &&
    Number.isFinite(rule.value) && rule.value >= 0 &&
    Number.isFinite(rule.minOrder) && rule.minOrder >= 0 &&
    (rule.maxDiscount === null || (Number.isFinite(rule.maxDiscount) && rule.maxDiscount >= 0));
}

exports.checkBilling = function (order, figures) {
  var items = itemsFor(order);
  var lines = order.billing?.lines;
  var hasHeaders = headerAmounts.every(field => figures[field] !== null);
  var complete = order.billing?.version === 1 && hasHeaders && validSaleItems(items) &&
    validCoupon(order.billing.coupon) && Array.isArray(lines) && lines.length === items.length &&
    items.every((item, index) => {
      var line = recordedLine(order, item, index);
      return line && Number.isFinite(line.gstRate) && line.gstRate >= 0 && line.gstRate <= 1 &&
        lineAmounts.every(field => typeof line[field] === 'number' && amount(line[field]) !== null);
    });

  if (complete) {
    try {
      var expected = pricing.computeWithRule(items, order.billing.coupon);
      var lineMismatch = expected.lines.some((line, index) => line.gstRate !== lines[index].gstRate ||
        lineAmounts.some(field => line[field] !== lines[index][field]));
      var headerMismatch = headerAmounts.some(field => expected[field] !== order[field]);
      var couponMismatch = (order.billing.coupon?.code || '') !== (order.coupon || '');
      return {
        available: true, matched: !lineMismatch && !headerMismatch && !couponMismatch,
        expected: expected, lineMismatch: lineMismatch, headerMismatch: headerMismatch, couponMismatch: couponMismatch
      };
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
    return { available: false, matched: null };
  }

  // Without a coupon, genuinely recorded rates and whole-paisa prices can verify legacy headers.
  if (!order.billing && !order.coupon && hasHeaders && items.length && items.every(it =>
      it && Number.isSafeInteger(Number(it.qty)) && Number(it.qty) > 0 &&
      amount(it.price) !== null && Number(Number(it.price).toFixed(2)) === Number(it.price) &&
      tax.explicitRate(it.gstRate) !== null)) {
    try {
      var verified = pricing.computeWithRule(items.map(it => ({ ...it, gstRate: tax.explicitRate(it.gstRate) })), null);
      return { available: true, matched: headerAmounts.every(field => verified[field] === figures[field]), expected: verified };
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }

  // Legacy estimates remain useful for Issue #1 diagnostics, but live rules cannot verify a sale.
  if (!order.billing && hasHeaders && items.length && items.every(it => it && amount(it.price) !== null &&
      Number.isFinite(Number(it.qty)) && Number(it.qty) > 0)) {
    try {
      var estimate = pricing.computeTotals(items, order.coupon);
      var differs = headerAmounts.some(field => estimate[field] !== figures[field]);
      return { available: false, matched: differs ? false : null, expected: estimate };
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  return { available: false, matched: null };
};

exports.render = function (order) {
  var calc = exports.computeInvoiceFigures(order);
  var check = exports.checkBilling(order, calc);
  var rowsHtml = '';

  calc.rows.forEach(function (r, idx) {
    rowsHtml += '<tr>' +
      '<td>' + (idx + 1) + '</td>' +
      '<td><strong>' + esc(r.name) + '</strong><div style="font-size:11px;color:#64748b">SKU: ' + esc(r.sku) + '</div></td>' +
      '<td>' + esc(r.hsn) + '</td>' +
      '<td class="r">' + esc(r.qty) + '</td>' +
      '<td class="r">' + money(r.price) + '</td>' +
      '<td class="r">' + (r.gstPercent === null ? 'Unavailable' : r.gstPercent + '%') + '</td>' +
      '<td class="r">' + money(r.line) + '</td>' +
      '<td class="r">' + money(r.discount) + '</td>' +
      '<td class="r">' + money(r.taxable) + '</td>' +
      '<td class="r">' + money(r.lineTax) + '</td>' +
      '<td class="r"><strong>' + money(r.net) + '</strong></td>' +
      '</tr>';
  });

  var differences = [];
  var totals = check.expected;
  if (totals && totals.total !== calc.total) {
    differences.push('Recalculated total (' + money(totals.total) +
      ') differs from recorded total (' + money(calc.total) + ').');
  }
  if (totals && totals.tax !== calc.tax) {
    differences.push('Recalculated line GST adds up to ' + money(totals.tax) +
      ', while recorded GST is ' + money(calc.tax) + '.');
  }
  if (totals && (totals.subtotal !== calc.subtotal || totals.discount !== calc.discount)) {
    differences.push('Recalculated subtotal and discount are ' + money(totals.subtotal) +
      ' and ' + money(totals.discount) + ', while recorded amounts are ' +
      money(calc.subtotal) + ' and ' + money(calc.discount) + '.');
  }
  if (check.lineMismatch) differences.push('Saved line figures differ from the sale-time inputs.');
  if (check.couponMismatch) differences.push('Saved coupon identifier differs from the recorded order coupon.');
  if (check.headerMismatch && !differences.length) differences.push('Saved header fields differ from the sale-time calculation.');
  var mismatchBanner = differences.length ? '<div class="warn-box">' +
    '<strong>Accountant Reconciliation Notice:</strong> ' + differences.join(' ') +
    (check.available ? '' : ' This comparison uses current rules and is an estimate.') + '</div>' : '';
  if (!calc.rows.length || calc.rows.some(row => row.lineTax === null || row.gstPercent === null ||
      row.line === null || row.discount === null || row.taxable === null || row.net === null)) {
    mismatchBanner += '<div class="warn-box">Historical line figures unavailable or incomplete.</div>';
  }
  if (!check.available) mismatchBanner += '<div class="warn-box">Independent historical verification unavailable.</div>';

  return '<!doctype html><html><head><meta charset="utf-8">' +
    '<title>Tax Invoice #' + order.id + ' - ' + esc(config.shop.name) + '</title>' +
    '<style>' +
    'body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;background:#f1f5f9;color:#0f172a;margin:0;padding:32px 16px}' +
    '.sheet{max-width:780px;margin:0 auto;background:#fff;border:1px solid #cbd5e1;border-radius:8px;padding:32px;box-shadow:0 4px 12px rgba(15,23,42,0.06)}' +
    '.hdr{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #0f172a;padding-bottom:18px;margin-bottom:20px}' +
    '.shop-title{font-size:22px;font-weight:700;margin:0 0 4px 0;color:#0f172a}' +
    '.meta{font-size:13px;color:#475569;line-height:1.5}' +
    '.badge{display:inline-block;padding:4px 10px;border-radius:4px;font-size:11px;font-weight:700;text-transform:uppercase;background:#e2e8f0;color:#1e293b}' +
    '.info-grid{display:flex;justify-content:space-between;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:14px 18px;margin-bottom:20px;font-size:13px}' +
    'table{width:100%;border-collapse:collapse;font-size:13px;margin-bottom:20px}' +
    'th{background:#f1f5f9;color:#334155;font-weight:600;text-transform:uppercase;font-size:11px;letter-spacing:0.03em;padding:10px 8px;border-bottom:2px solid #cbd5e1;text-align:left}' +
    'td{padding:10px 8px;border-bottom:1px solid #e2e8f0;vertical-align:top}' +
    '.r{text-align:right}' +
    '.totals-wrap{display:flex;justify-content:flex-end}' +
    '.totals-table{width:320px;font-size:13px}' +
    '.totals-table td{padding:6px 8px;border-bottom:1px solid #f1f5f9}' +
    '.totals-table tr.grand td{font-size:16px;font-weight:700;border-top:2px solid #0f172a;border-bottom:none;padding-top:10px}' +
    '.warn-box{margin-top:20px;padding:12px 16px;background:#fef2f2;border:1px solid #fecaca;border-left:4px solid #dc2626;color:#991b1b;font-size:13px;border-radius:4px}' +
    '.actions{margin-top:24px;padding-top:16px;border-top:1px dashed #cbd5e1;display:flex;justify-content:space-between;align-items:center;font-size:12px;color:#64748b}' +
    '.btn-print{background:#0f172a;color:#fff;border:none;padding:8px 16px;border-radius:5px;cursor:pointer;font-size:13px;font-weight:600}' +
    '@media print{body{background:#fff;padding:0}.sheet{border:none;box-shadow:none;padding:0}.btn-print{display:none}}' +
    '</style></head><body>' +
    '<div class="sheet">' +
    '<div class="hdr">' +
    '<div><h1 class="shop-title">' + esc(config.shop.name) + '</h1>' +
    '<div class="meta">' + esc(config.shop.address) + '<br>Phone: ' + esc(config.shop.phone) + '<br><strong>GSTIN: ' + esc(config.shop.gstin) + '</strong> &middot; State: ' + esc(config.shop.stateCode) + '</div></div>' +
    '<div style="text-align:right"><span class="badge">Tax Invoice</span>' +
    '<h2 style="margin:8px 0 2px 0;font-size:18px">INV-' + order.id + '</h2>' +
    '<div class="meta">Date: ' + esc(order.date) + '<br>Status: ' + esc((order.status || 'completed').toUpperCase()) + '</div></div>' +
    '</div>' +
    '<div class="info-grid">' +
    '<div><strong>Billed To:</strong><br>' + esc(order.customer || 'Walk-in Customer') + '</div>' +
    '<div><strong>Payment Mode:</strong><br>' + esc((order.paymentMode || 'cash').toUpperCase()) + '</div>' +
    '<div><strong>Promo Applied:</strong><br>' + (order.coupon ? esc(order.coupon) : 'None') + '</div>' +
    '</div>' +
    '<table><thead><tr><th>#</th><th>Item Description</th><th>HSN</th><th class="r">Qty</th><th class="r">Rate</th><th class="r">GST %</th><th class="r">Line Gross</th><th class="r">Discount</th><th class="r">Taxable</th><th class="r">GST Amt</th><th class="r">Line Total</th></tr></thead>' +
    '<tbody>' + rowsHtml + '</tbody></table>' +
    '<div class="totals-wrap"><table class="totals-table">' +
    '<tr><td>Gross Subtotal</td><td class="r">' + money(calc.subtotal) + '</td></tr>' +
    '<tr><td>CGST + SGST (Total GST)</td><td class="r">' + money(calc.tax) + '</td></tr>' +
    (calc.discount !== 0 ? '<tr><td>Coupon Discount (' + esc(order.coupon) + ')</td><td class="r" style="color:#16a34a">' + (calc.discount === null ? money(null) : '-' + money(calc.discount)) + '</td></tr>' : '') +
    '<tr class="grand"><td>Invoice Total</td><td class="r">' + money(calc.total) + '</td></tr>' +
    '</table></div>' +
    mismatchBanner +
    '<div class="actions">' +
    '<span>Computer generated tax invoice &middot; Subject to Pune Jurisdiction</span>' +
    '<button class="btn-print" onclick="window.print()">Print Invoice</button>' +
    '</div>' +
    '</div></body></html>';
};
