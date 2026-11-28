var inventory = require('./inventory');
var ledger = require('./ledger');
var invoice = require('./invoice');

function round2(n) {
  return Math.round((Number(n) + 1e-9) * 100) / 100;
}

exports.getDashboardSummary = function (db) {
  var orders = db.orders || [];
  var activeOrders = orders.filter(function (o) {
    return (o.status || 'completed') !== 'cancelled';
  });

  var grossRevenue = 0;
  var totalTaxCollected = 0;
  var totalDiscountGiven = 0;
  var pendingCount = 0;
  var cancelledCount = 0;

  for (var i = 0; i < orders.length; i++) {
    var o = orders[i];
    if (o.status === 'cancelled') {
      cancelledCount++;
      continue;
    }
    if (o.status === 'pending') {
      pendingCount++;
    }
    grossRevenue += Number(o.total || 0);
    totalTaxCollected += Number(o.tax || 0);
    totalDiscountGiven += Number(o.discount || 0);
  }

  var customers = ledger.listCustomers(db);
  var totalKhataReceivable = 0;
  for (var j = 0; j < customers.length; j++) {
    totalKhataReceivable += Number(customers[j].balance || 0);
  }

  var invSummary = inventory.summarize(db.products || []);
  var recon = exports.getGstReconciliation(db);

  return {
    grossRevenue: round2(grossRevenue),
    totalTaxCollected: round2(totalTaxCollected),
    totalDiscountGiven: round2(totalDiscountGiven),
    totalOrders: orders.length,
    activeOrdersCount: activeOrders.length,
    pendingCount: pendingCount,
    cancelledCount: cancelledCount,
    totalKhataReceivable: round2(totalKhataReceivable),
    inventory: invSummary,
    reconciliationMismatchCount: recon.mismatchCount,
    reconciliationUnavailableCount: recon.unavailableCount,
    reconciliationTotalDelta: recon.totalDelta
  };
};

// Displays recorded invoice figures separately from the independent verification.
exports.getGstReconciliation = function (db) {
  var orders = db.orders || [];
  var rows = [];
  var mismatchCount = 0;
  var unavailableCount = 0;
  var totalDelta = 0;

  for (var i = 0; i < orders.length; i++) {
    var o = orders[i];
    if (o.status === 'cancelled') continue;

    var printed = invoice.computeInvoiceFigures(o);
    var check = invoice.checkBilling(o, printed);
    var delta = check.expected ? round2(check.expected.total - printed.total) : null;
    if (!check.available) unavailableCount++;

    if (check.matched === false) {
      mismatchCount++;
      totalDelta = round2(totalDelta + Math.abs(delta));
    }

    rows.push({
      orderId: o.id,
      date: o.date,
      customer: o.customer || 'Walk-in',
      coupon: o.coupon || '',
      ledgerSubtotal: printed.subtotal,
      ledgerDiscount: printed.discount,
      ledgerTax: printed.tax,
      ledgerTotal: printed.total,
      invoiceDiscount: printed.discount,
      invoiceTax: printed.tax,
      invoiceTotal: printed.total,
      delta: delta,
      matched: check.matched,
      ...(!check.available && { verification: 'unavailable' })
    });
  }

  return {
    totalChecked: rows.length,
    mismatchCount: mismatchCount,
    ...(unavailableCount > 0 && { unavailableCount: unavailableCount }),
    totalDelta: totalDelta,
    rows: rows
  };
};
