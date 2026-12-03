// 80mm Counter Memo (ZERO Khata balance, ZERO GSTIN, ZERO tax columns)
export function buildCounterMemoHtml(memo, shop = {}) {
  const rowsHtml = memo.lines
    .map(
      (l, i) => `
      <tr>
        <td style="padding:3px 0;">${i + 1}. ${l.name}</td>
        <td style="text-align:center;">${l.qty}</td>
        <td style="text-align:right;">${Number(l.unit_price).toFixed(2)}</td>
        <td style="text-align:right;">${Number(l.netLine).toFixed(2)}</td>
      </tr>`
    )
    .join('');

  const dueThisBill = Math.max(0, Number(memo.netPayable) - Number(memo.paidAmount));

  return `
  <div style="width:76mm;font-family:'Courier New',monospace;font-size:12px;color:#000;padding:4px;">
    <div style="text-align:center;border-bottom:1px dashed #000;padding-bottom:6px;">
      <strong style="font-size:15px;">${shop.shop_name || 'VTEL Spares & Service'}</strong><br/>
      <span>${shop.shop_address || ''}</span><br/>
      <span>Ph: ${shop.shop_phone || ''}</span><br/>
      <strong style="display:inline-block;margin-top:4px;border:1px solid #000;padding:1px 6px;">ESTIMATE / CASH MEMO</strong>
    </div>
    <div style="margin:6px 0;font-size:11px;border-bottom:1px dashed #000;padding-bottom:6px;">
      <div>Memo No: <strong>${memo.memoNo}</strong></div>
      <div>Date: ${memo.dateStr}</div>
      <div>Customer: ${memo.customerName} (${memo.customerPhone || ''})</div>
    </div>
    <table style="width:100%;border-collapse:collapse;font-size:11px;">
      <thead>
        <tr style="border-bottom:1px solid #000;">
          <th style="text-align:left;">Item</th>
          <th style="text-align:center;">Qty</th>
          <th style="text-align:right;">Rate</th>
          <th style="text-align:right;">Amt</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
    <div style="border-top:1px dashed #000;margin-top:6px;padding-top:6px;font-size:12px;">
      <div style="display:flex;justify-content:space-between;"><span>Gross Total:</span><span>₹${Number(memo.rawSubtotal).toFixed(2)}</span></div>
      ${memo.totalSavings > 0 ? `<div style="display:flex;justify-content:space-between;font-weight:bold;"><span>YOU SAVED:</span><span>₹${Number(memo.totalSavings).toFixed(2)}</span></div>` : ''}
      <div style="display:flex;justify-content:space-between;font-size:14px;font-weight:bold;border-top:1px solid #000;margin-top:4px;padding-top:4px;">
        <span>NET PAYABLE:</span><span>₹${Number(memo.netPayable).toFixed(2)}</span>
      </div>
      <div style="display:flex;justify-content:space-between;"><span>Paid Today:</span><span>₹${Number(memo.paidAmount).toFixed(2)}</span></div>
      <div style="display:flex;justify-content:space-between;"><span>Bill Balance:</span><span>₹${dueThisBill.toFixed(2)}</span></div>
    </div>
    <div style="text-align:center;margin-top:8px;border-top:1px dashed #000;padding-top:6px;font-size:10px;">
      ${shop.memo_footer_text || 'Goods once sold will be exchanged within 7 days only if seal & flex are intact.'}
    </div>
  </div>`;
}

// Statutory Official GST Tax Invoice (Printed on-demand from Saved GST Register)
export function buildGstTaxInvoiceHtml(gstInv, items = [], shop = {}) {
  const isIgst = Number(gstInv.igst_total || 0) > 0;
  const rowsHtml = items
    .map(
      (it, idx) => `
      <tr>
        <td>${idx + 1}</td>
        <td>${it.item_description}</td>
        <td>${it.hsn_code}</td>
        <td style="text-align:center;">${it.qty}</td>
        <td style="text-align:right;">${Number(it.taxable_value).toFixed(2)}</td>
        ${
          isIgst
            ? `<td style="text-align:right;">${Number(it.igst_amount).toFixed(2)}</td>`
            : `<td style="text-align:right;">${Number(it.cgst_amount).toFixed(2)}</td><td style="text-align:right;">${Number(it.sgst_amount).toFixed(2)}</td>`
        }
        <td style="text-align:right;">${Number(it.line_total).toFixed(2)}</td>
      </tr>`
    )
    .join('');

  return `
  <div style="width:190mm;font-family:Arial,sans-serif;font-size:12px;color:#000;padding:12px;border:1px solid #000;">
    <div style="text-align:center;border-bottom:1px solid #000;padding-bottom:8px;">
      <strong style="font-size:18px;">TAX INVOICE</strong><br/>
      <strong>${shop.shop_name || 'VTEL Spares & Service'}</strong> | GSTIN: <strong>${shop.shop_gstin || '29XXXXXXXXXX1Z5'}</strong><br/>
      <span>${shop.shop_address || ''} | State Code: ${shop.shop_state_code || '29'}</span>
    </div>
    <div style="display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid #000;">
      <div>
        <strong>Billed To:</strong> ${gstInv.customer_name}<br/>
        <strong>Customer GSTIN:</strong> ${gstInv.customer_gstin || 'Unregistered (B2C)'}<br/>
        <strong>Place of Supply:</strong> ${gstInv.place_of_supply || '29'}
      </div>
      <div style="text-align:right;">
        <strong>Invoice No:</strong> ${gstInv.gst_invoice_no}<br/>
        <strong>Date:</strong> ${new Date(gstInv.created_at || Date.now()).toLocaleDateString('en-IN')}<br/>
        ${gstInv.neft_utr_ref ? `<strong>Bank UTR:</strong> ${gstInv.neft_utr_ref}` : ''}
      </div>
    </div>
    <table style="width:100%;border-collapse:collapse;margin-top:8px;font-size:11px;" border="1" cellpadding="4">
      <thead>
        <tr>
          <th>#</th><th>Item Description</th><th>HSN</th><th>Qty</th><th>Taxable Val</th>
          ${isIgst ? '<th>IGST</th>' : '<th>CGST</th><th>SGST</th>'}
          <th>Total</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
    <div style="margin-top:10px;text-align:right;font-size:13px;">
      <div>Total Taxable Value: <strong>₹${Number(gstInv.taxable_total).toFixed(2)}</strong></div>
      ${
        isIgst
          ? `<div>Total IGST: <strong>₹${Number(gstInv.igst_total).toFixed(2)}</strong></div>`
          : `<div>Total CGST: <strong>₹${Number(gstInv.cgst_total).toFixed(2)}</strong> | Total SGST: <strong>₹${Number(gstInv.sgst_total).toFixed(2)}</strong></div>`
      }
      <div style="font-size:15px;margin-top:4px;">GRAND TOTAL: <strong>₹${Number(gstInv.gst_grand_total).toFixed(2)}</strong></div>
    </div>
  </div>`;
}

export function triggerPrintHtml(htmlContent) {
  const frame = document.createElement('iframe');
  frame.style.position = 'fixed';
  frame.style.right = '0';
  frame.style.bottom = '0';
  frame.style.width = '0';
  frame.style.height = '0';
  frame.style.border = '0';
  document.body.appendChild(frame);
  frame.contentDocument.open();
  frame.contentDocument.write(`<html><body onload="window.print();">${htmlContent}</body></html>`);
  frame.contentDocument.close();
  setTimeout(() => document.body.removeChild(frame), 1500);
}