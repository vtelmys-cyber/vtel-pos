// ============================================================================
// VTEL POS — 80mm Thermal Print Engine (Counter Memo, GST Tax Invoice, Estimate)
// Safe printable width: 72mm centered on 80mm thermal roll paper
// Separate print profiles:
//   - Counter Memo & Estimate -> settings.shop_name ("VTEL"), zero GST/tax leakage
//     (Per-piece discounts stay internal to billing; memo highlights TOTAL DISCOUNT only)
//   - Official GST Tax Invoice -> settings.gst_print_profile (legal name, GSTIN, address, bank, terms)
// ============================================================================

function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escMultiline(val) {
  return esc(val).replace(/\r?\n/g, '<br/>');
}

function num(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function money(val) {
  return num(val).toFixed(2);
}

function brandText(raw, fallback = 'VTEL') {
  const s = String(raw || '').trim();
  if (!s) return fallback;
  return s.replace(/mobix/gi, 'VTEL');
}

// Counter Memo / Estimate header — NEVER reads gst_print_profile or shop_gstin
function getCounterShopHeader(settings = {}) {
  const shopName = brandText(settings.shop_name, 'VTEL');
  const tagline = brandText(
    settings.print_header_tagline || settings.shop_tagline,
    'Wholesale & Retail Mobile Spares'
  );
  const address = brandText(settings.shop_address || '', '');
  const phone = String(settings.shop_phone || '').trim();
  const footer = brandText(
    settings.print_footer_note || settings.memo_footer_text,
    'Check combo/display before pasting. No warranty after pasting.'
  );
  return { shopName, tagline, address, phone, footer };
}

// Statutory GST Tax Invoice header — reads dedicated settings.gst_print_profile
function getGstPrintHeader(settings = {}) {
  const gp = settings.gst_print_profile || {};
  const legalName = String(gp.legal_name || '').trim() || brandText(settings.shop_name, 'VTEL');
  const tradeName = String(gp.trade_name || '').trim();
  const tagline = String(gp.tagline || '').trim();
  const gstin = String(gp.gstin || settings.shop_gstin || '').trim().toUpperCase();
  const address = String(gp.address || '').trim() || String(settings.shop_address || '').trim();
  const phone = String(gp.phone || '').trim() || String(settings.shop_phone || '').trim();
  const email = String(gp.email || '').trim();
  const stateName = String(gp.state_name || '').trim() || 'Karnataka';
  const stateCode = String(gp.state_code || settings.shop_state_code || '29').trim();
  const bankDetails = String(gp.bank_details || '').trim();
  const termsNote =
    String(gp.terms_note || '').trim() ||
    'Goods once sold will not be taken back. Subject to local jurisdiction. E.&O.E.';
  const signatoryLabel =
    String(gp.signatory_label || '').trim() || `For ${legalName} — Authorised Signatory`;

  return {
    legalName,
    tradeName,
    tagline,
    gstin,
    address,
    phone,
    email,
    stateName,
    stateCode,
    bankDetails,
    termsNote,
    signatoryLabel
  };
}

function baseThermalCss() {
  return `
    @page {
      size: 80mm auto;
      margin: 0;
    }
    * {
      box-sizing: border-box;
      -webkit-print-color-adjust: exact;
      print-color-adjust: exact;
    }
    html, body {
      margin: 0;
      padding: 0;
      width: 80mm;
      background: #fff;
      color: #000;
      font-family: Arial, Helvetica, sans-serif;
      font-size: 11px;
      line-height: 1.3;
    }
    .receipt {
      width: 72mm;
      margin: 0 auto;
      padding: 3mm 1.5mm 6mm 1.5mm;
    }
    .center { text-align: center; }
    .left { text-align: left; }
    .right { text-align: right; }
    .bold { font-weight: 700; }
    .shop-name {
      font-size: 17px;
      font-weight: 800;
      letter-spacing: 0.4px;
      line-height: 1.15;
      word-break: break-word;
    }
    .trade-name {
      font-size: 10.5px;
      font-weight: 700;
      margin-top: 1px;
      word-break: break-word;
    }
    .tagline {
      font-size: 9.5px;
      margin-top: 1px;
      word-break: break-word;
    }
    .doc-badge {
      display: inline-block;
      margin: 4px auto 2px auto;
      padding: 2px 8px;
      border: 1.5px solid #000;
      font-size: 10px;
      font-weight: 800;
      letter-spacing: 0.5px;
      text-transform: uppercase;
    }
    .void-banner {
      margin: 4px 0;
      padding: 3px;
      border: 2px solid #000;
      text-align: center;
      font-size: 12px;
      font-weight: 800;
      letter-spacing: 1px;
    }
    .rule {
      border: none;
      border-top: 1px dashed #000;
      margin: 4px 0;
    }
    .bank-box {
      margin-top: 4px;
      padding: 3px 4px;
      border: 1px dashed #000;
      font-size: 9px;
      line-height: 1.3;
      text-align: left;
      word-break: break-word;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      table-layout: fixed;
      font-variant-numeric: tabular-nums;
    }
    .meta-table td {
      font-size: 10px;
      padding: 1px 0;
      vertical-align: top;
      word-break: break-word;
    }
    .items-table th {
      font-size: 9.5px;
      font-weight: 800;
      text-transform: uppercase;
      padding: 3px 1px;
      border-top: 1px solid #000;
      border-bottom: 1px solid #000;
      white-space: nowrap;
    }
    .items-table td {
      font-size: 10px;
      padding: 3px 1px;
      vertical-align: top;
      border-bottom: 1px dotted #777;
      word-break: break-word;
    }
    .items-table tr:last-child td {
      border-bottom: none;
    }
    .sub-line {
      font-size: 8.8px;
      color: #222;
      margin-top: 1px;
    }
    .num {
      white-space: nowrap;
      text-align: right;
      font-variant-numeric: tabular-nums;
    }
    .qty {
      white-space: nowrap;
      text-align: center;
      font-variant-numeric: tabular-nums;
    }
    .totals-table td {
      font-size: 10.5px;
      padding: 1.5px 0;
      font-variant-numeric: tabular-nums;
    }
    .disc-highlight-box {
      border: 2px solid #000;
      background: #fff;
      padding: 3px 5px;
      margin: 3px 0;
    }
    .disc-highlight-box td {
      font-size: 11.5px;
      font-weight: 800;
      padding: 1px 0;
      border: none;
    }
    .disc-highlight-note {
      font-size: 9px;
      font-weight: 800;
      text-align: center;
      text-transform: uppercase;
      letter-spacing: 0.35px;
      padding-top: 2px !important;
      border-top: 1px dashed #000 !important;
    }
    .grand-row td {
      font-size: 13px;
      font-weight: 800;
      padding: 4px 2px;
      border-top: 1.5px solid #000;
      border-bottom: 1.5px solid #000;
    }
    .footer {
      font-size: 9px;
      text-align: center;
      margin-top: 6px;
      line-height: 1.3;
    }
    .no-print {
      text-align: center;
      padding: 8px;
      border-bottom: 1px solid #cbd5e1;
      background: #f8fafc;
    }
    .no-print button {
      padding: 6px 14px;
      margin: 0 4px;
      font-size: 12px;
      font-weight: 700;
      cursor: pointer;
    }
    @media print {
      .no-print { display: none !important; }
      body { width: 80mm; }
      .receipt { width: 72mm; }
    }
  `;
}

function wrapHtml(title, bodyInner) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>${esc(title)}</title>
  <style>${baseThermalCss()}</style>
</head>
<body>
  <div class="no-print">
    <button type="button" onclick="window.print()">Print 80mm</button>
    <button type="button" onclick="window.close()">Close</button>
  </div>
  <div class="receipt">
    ${bodyInner}
  </div>
</body>
</html>`;
}

// ============================================================================
// 1. COUNTER MEMO (Zero-Leakage: NO GST firm name, NO GSTIN, NO old Khata balance,
//    NO per-piece discount line — shows highlighted TOTAL DISCOUNT box only)
// ============================================================================
export function buildCounterMemoHtml(memo = {}, settings = {}) {
  const hdr = getCounterShopHeader(settings);
  const memoNo = memo.memoNo || memo.memo_no || memo.invoice_no || 'MEMO';
  const dateStr =
    memo.dateStr ||
    String(memo.created_at || new Date().toISOString()).slice(0, 16).replace('T', ' ');
  const custName = String(
    memo.customerName || memo.customer_name || 'Walk-in Customer'
  ).trim();
  const custPhone = String(memo.customerPhone || memo.customer_phone || '').trim();
  const isVoid =
    String(memo.status || '').toUpperCase() === 'VOID' ||
    String(memo.last_edit_reason || '').startsWith('VOIDED:');

  const lines = Array.isArray(memo.lines)
    ? memo.lines
    : Array.isArray(memo.items)
    ? memo.items
    : [];
  let calcGross = 0;
  let calcNetSum = 0;

  const rowsHtml = lines
    .map((l, idx) => {
      const name = esc(l.name || l.product_name || 'Item');
      const qty = num(l.qty, 0);
      const rate = num(l.unit_price ?? l.actual_price ?? l.rate, 0);
      const grossLine = qty * rate;
      const netLine =
        l.netLine !== undefined
          ? num(l.netLine)
          : l.subtotal !== undefined
          ? num(l.subtotal)
          : grossLine;

      // Print gross line amount so Qty x Rate = Amt reconciles cleanly to Sub
      const displayAmt = rate > 0 || qty === 0 ? grossLine : netLine;

      calcGross += displayAmt;
      calcNetSum += netLine;

      return `
      <tr>
        <td class="left">${idx + 1}. ${name}</td>
        <td class="qty">${qty}</td>
        <td class="num">${money(rate)}</td>
        <td class="num bold">${money(displayAmt)}</td>
      </tr>`;
    })
    .join('');

  const totalUnits = lines.reduce((s, l) => s + num(l.qty, 0), 0);
  const rawSubtotal =
    memo.rawSubtotal !== undefined
      ? num(memo.rawSubtotal)
      : memo.gross !== undefined
      ? num(memo.gross)
      : memo.gross_amount !== undefined
      ? num(memo.gross_amount)
      : calcGross;

  const netPayable =
    memo.netPayable !== undefined
      ? num(memo.netPayable)
      : memo.net_payable !== undefined
      ? num(memo.net_payable)
      : calcNetSum;

  const totalSavings =
    memo.totalSavings !== undefined
      ? num(memo.totalSavings)
      : memo.discount !== undefined
      ? num(memo.discount)
      : rawSubtotal - netPayable;

  const cashPaid = num(memo.cashPaid ?? memo.cash_paid, 0);
  const upiPaid = num(memo.upiPaid ?? memo.upi_paid, 0);
  const neftPaid = num(memo.neftPaid ?? memo.neft_paid, 0);
  const paidAmount =
    memo.paidAmount !== undefined
      ? num(memo.paidAmount)
      : memo.paid_amount !== undefined
      ? num(memo.paid_amount)
      : cashPaid + upiPaid + neftPaid;

  const billBalance = netPayable - paidAmount;

  const discountBlockHtml =
    totalSavings > 0.009
      ? `<tr>
           <td colspan="2" style="padding:2px 0;">
             <div class="disc-highlight-box">
               <table>
                 <tr>
                   <td class="left" style="width:62%;">TOTAL DISCOUNT</td>
                   <td class="num" style="width:38%;">-₹${money(totalSavings)}</td>
                 </tr>
                 <tr>
                   <td colspan="2" class="disc-highlight-note">&#9733; YOU SAVED ₹${money(totalSavings)} ON THIS BILL! &#9733;</td>
                 </tr>
               </table>
             </div>
           </td>
         </tr>`
      : totalSavings < -0.009
      ? `<tr>
           <td>Return Discount Adj.</td>
           <td class="num">+₹${money(Math.abs(totalSavings))}</td>
         </tr>`
      : '';

  const body = `
    <div class="center">
      <div class="shop-name">${esc(hdr.shopName)}</div>
      ${hdr.tagline ? `<div class="tagline">${esc(hdr.tagline)}</div>` : ''}
      ${hdr.address ? `<div class="tagline">${escMultiline(hdr.address)}</div>` : ''}
      ${hdr.phone ? `<div class="tagline">Ph: ${esc(hdr.phone)}</div>` : ''}
      <div class="doc-badge">Counter Memo / Estimate</div>
    </div>

    ${isVoid ? `<div class="void-banner">*** VOID / CANCELLED ***</div>` : ''}

    <hr class="rule" />
    <table class="meta-table">
      <tr>
        <td style="width:55%;"><strong>Memo:</strong> ${esc(memoNo)}</td>
        <td class="right" style="width:45%;">${esc(dateStr)}</td>
      </tr>
      <tr>
        <td colspan="2"><strong>Party:</strong> ${esc(custName)}${custPhone ? ` (${esc(custPhone)})` : ''}</td>
      </tr>
    </table>

    <table class="items-table" style="margin-top:3px;">
      <thead>
        <tr>
          <th class="left" style="width:48%;">Item</th>
          <th class="qty" style="width:12%;">Qty</th>
          <th class="num" style="width:19%;">Rate</th>
          <th class="num" style="width:21%;">Amt</th>
        </tr>
      </thead>
      <tbody>
        ${rowsHtml || `<tr><td colspan="4" class="center">No items</td></tr>`}
      </tbody>
    </table>

    <hr class="rule" />
    <table class="totals-table">
      <tr>
        <td style="width:62%;">Items: ${lines.length} | Total Qty: ${totalUnits}</td>
        <td class="num" style="width:38%;">Sub: ₹${money(rawSubtotal)}</td>
      </tr>
      ${discountBlockHtml}
      <tr class="grand-row">
        <td>NET PAYABLE</td>
        <td class="num">₹${money(netPayable)}</td>
      </tr>
      ${cashPaid > 0 ? `<tr><td>Paid (Cash)</td><td class="num">₹${money(cashPaid)}</td></tr>` : ''}
      ${upiPaid > 0 ? `<tr><td>Paid (UPI)</td><td class="num">₹${money(upiPaid)}</td></tr>` : ''}
      ${neftPaid > 0 ? `<tr><td>Paid (Bank / NEFT)</td><td class="num">₹${money(neftPaid)}</td></tr>` : ''}
      ${
        cashPaid === 0 && upiPaid === 0 && neftPaid === 0 && paidAmount > 0
          ? `<tr><td>Paid Amount</td><td class="num">₹${money(paidAmount)}</td></tr>`
          : ''
      }
      ${
        billBalance > 0.009
          ? `<tr><td class="bold">Bill Balance Due</td><td class="num bold">₹${money(billBalance)}</td></tr>`
          : billBalance < -0.009
          ? `<tr><td class="bold">Change / Extra Paid</td><td class="num bold">₹${money(Math.abs(billBalance))}</td></tr>`
          : ''
      }
    </table>

    <hr class="rule" />
    <div class="footer">
      <div>${esc(hdr.footer)}</div>
      <div class="bold" style="margin-top:3px;">Thank you — Visit ${esc(hdr.shopName)} Again!</div>
    </div>
  `;

  return wrapHtml(`${hdr.shopName} Memo - ${memoNo}`, body);
}

// ============================================================================
// 2. OFFICIAL GST TAX INVOICE (Uses dedicated settings.gst_print_profile)
// ============================================================================
export function buildGstTaxInvoiceHtml(inv = {}, items = [], settings = {}) {
  const hdr = getGstPrintHeader(settings);
  const invNo = inv.gst_invoice_no || inv.invoice_no || 'GST-INV';
  const dateStr = String(
    inv.invoice_date || inv.created_at || new Date().toISOString()
  ).slice(0, 10);
  const custName = esc(inv.customer_name || 'B2C Customer');

  const rawCustGstin = String(inv.customer_gstin || '').trim().toUpperCase();
  const custGstin = ['B2C', 'UNREGISTERED', 'NAN', 'NULL', ''].includes(rawCustGstin)
    ? ''
    : rawCustGstin;

  const isVoid = String(inv.status || '').toUpperCase() === 'VOID';
  const supplyType = custGstin ? 'B2B' : 'B2C';
  const defaultPos = `${hdr.stateName} (${hdr.stateCode})`;
  const placeOfSupply = String(inv.place_of_supply || inv.state_code || defaultPos);

  const contactParts = [];
  if (hdr.phone) contactParts.push(`Ph: ${esc(hdr.phone)}`);
  if (hdr.email) contactParts.push(esc(hdr.email));

  const itemList =
    Array.isArray(items) && items.length
      ? items
      : Array.isArray(inv.gst_invoice_items)
      ? inv.gst_invoice_items
      : [];

  let sumTaxable = 0;
  let sumCgst = 0;
  let sumSgst = 0;
  let sumIgst = 0;
  let sumLineTotal = 0;
  const hsnMap = new Map();

  const rowsHtml = itemList
    .map((it, idx) => {
      const desc = esc(it.item_description || it.product_name || 'Spare Part');
      const hsn = String(it.hsn_code || '8517').trim();
      const qty = num(it.qty, 1);
      const ratePct = num(it.gst_rate, 18);
      const taxable = num(it.taxable_value, 0);
      const cgst = num(it.cgst_amount, 0);
      const sgst = num(it.sgst_amount, 0);
      const igst = num(it.igst_amount, 0);
      const gstAmt = cgst + sgst + igst;
      const total = num(it.line_total, taxable + gstAmt);

      sumTaxable += taxable;
      sumCgst += cgst;
      sumSgst += sgst;
      sumIgst += igst;
      sumLineTotal += total;

      const hsnKey = `${hsn}|${ratePct}`;
      const prev = hsnMap.get(hsnKey) || { hsn, ratePct, taxable: 0, cgst: 0, sgst: 0, igst: 0 };
      prev.taxable += taxable;
      prev.cgst += cgst;
      prev.sgst += sgst;
      prev.igst += igst;
      hsnMap.set(hsnKey, prev);

      return `
      <tr>
        <td class="left">
          <div>${idx + 1}. ${desc}</div>
          <div class="sub-line">HSN:${esc(hsn)} • ${ratePct}%</div>
        </td>
        <td class="qty">${qty}</td>
        <td class="num">${money(taxable)}</td>
        <td class="num">${money(gstAmt)}</td>
        <td class="num bold">${money(total)}</td>
      </tr>`;
    })
    .join('');

  const taxableTotal = num(inv.taxable_total, 0) > 0 ? num(inv.taxable_total) : sumTaxable;
  const cgstTotal = num(inv.cgst_total, 0) > 0 ? num(inv.cgst_total) : sumCgst;
  const sgstTotal = num(inv.sgst_total, 0) > 0 ? num(inv.sgst_total) : sumSgst;
  const igstTotal = num(inv.igst_total, 0) > 0 ? num(inv.igst_total) : sumIgst;
  const grandTotal =
    num(inv.gst_grand_total, 0) > 0
      ? num(inv.gst_grand_total)
      : sumLineTotal || taxableTotal + cgstTotal + sgstTotal + igstTotal;
  const roundOff = grandTotal - (taxableTotal + cgstTotal + sgstTotal + igstTotal);

  const hsnRowsHtml = Array.from(hsnMap.values())
    .map(
      (h) => `
      <tr>
        <td class="left">${esc(h.hsn)} (${h.ratePct}%)</td>
        <td class="num">${money(h.taxable)}</td>
        <td class="num">${money(h.cgst + h.sgst)}</td>
        <td class="num">${money(h.igst)}</td>
      </tr>`
    )
    .join('');

  const body = `
    <div class="center">
      <div class="shop-name">${esc(hdr.legalName)}</div>
      ${hdr.tradeName ? `<div class="trade-name">(${esc(hdr.tradeName)})</div>` : ''}
      ${hdr.tagline ? `<div class="tagline">${esc(hdr.tagline)}</div>` : ''}
      ${hdr.address ? `<div class="tagline">${escMultiline(hdr.address)}</div>` : ''}
      ${contactParts.length ? `<div class="tagline">${contactParts.join(' | ')}</div>` : ''}
      <div class="tagline">State: ${esc(hdr.stateName)} (${esc(hdr.stateCode)})</div>
      ${hdr.gstin ? `<div class="tagline bold">GSTIN: ${esc(hdr.gstin)}</div>` : ''}
      <div class="doc-badge">Tax Invoice (${supplyType})</div>
    </div>

    ${isVoid ? `<div class="void-banner">*** CANCELLED / VOID ***</div>` : ''}

    <hr class="rule" />
    <table class="meta-table">
      <tr>
        <td style="width:58%;"><strong>Inv No:</strong> ${esc(invNo)}</td>
        <td class="right" style="width:42%;"><strong>Date:</strong> ${esc(dateStr)}</td>
      </tr>
      <tr>
        <td colspan="2"><strong>Buyer:</strong> ${custName}</td>
      </tr>
      <tr>
        <td colspan="2"><strong>GSTIN:</strong> ${custGstin ? esc(custGstin) : 'Unregistered (B2C)'}</td>
      </tr>
      <tr>
        <td colspan="2"><strong>Place of Supply:</strong> ${esc(placeOfSupply)}</td>
      </tr>
    </table>

    <table class="items-table" style="margin-top:3px;">
      <thead>
        <tr>
          <th class="left" style="width:40%;">Item / HSN</th>
          <th class="qty" style="width:10%;">Qty</th>
          <th class="num" style="width:17%;">Taxbl</th>
          <th class="num" style="width:15%;">GST</th>
          <th class="num" style="width:18%;">Total</th>
        </tr>
      </thead>
      <tbody>
        ${rowsHtml || `<tr><td colspan="5" class="center">No tax items</td></tr>`}
      </tbody>
    </table>

    <hr class="rule" />
    <table class="totals-table">
      <tr>
        <td style="width:60%;">Taxable Value</td>
        <td class="num" style="width:40%;">₹${money(taxableTotal)}</td>
      </tr>
      ${
        igstTotal > 0.009
          ? `<tr><td>IGST</td><td class="num">₹${money(igstTotal)}</td></tr>`
          : `<tr><td>CGST</td><td class="num">₹${money(cgstTotal)}</td></tr>
             <tr><td>SGST</td><td class="num">₹${money(sgstTotal)}</td></tr>`
      }
      ${
        Math.abs(roundOff) >= 0.01
          ? `<tr><td>Round Off</td><td class="num">${roundOff > 0 ? '+' : ''}₹${money(roundOff)}</td></tr>`
          : ''
      }
      <tr class="grand-row">
        <td>GRAND TOTAL</td>
        <td class="num">₹${money(grandTotal)}</td>
      </tr>
    </table>

    ${
      hsnRowsHtml
        ? `<hr class="rule" />
           <div class="sub-line bold" style="margin-bottom:2px;">HSN Tax Summary</div>
           <table class="items-table">
             <thead>
               <tr>
                 <th class="left" style="width:34%;">HSN (Rate)</th>
                 <th class="num" style="width:24%;">Taxbl</th>
                 <th class="num" style="width:22%;">C+SGST</th>
                 <th class="num" style="width:20%;">IGST</th>
               </tr>
             </thead>
             <tbody>${hsnRowsHtml}</tbody>
           </table>`
        : ''
    }

    ${
      hdr.bankDetails
        ? `<div class="bank-box"><strong>Bank Details:</strong><br/>${escMultiline(hdr.bankDetails)}</div>`
        : ''
    }

    <hr class="rule" />
    <div class="footer">
      <div>${escMultiline(hdr.termsNote)}</div>
      <div class="bold" style="margin-top:4px;">${esc(hdr.signatoryLabel)}</div>
    </div>
  `;

  return wrapHtml(`${hdr.legalName} Tax Invoice - ${invNo}`, body);
}

// ============================================================================
// 3. NON-POSTING ESTIMATE / QUOTATION (80mm Print — Counter profile only)
// ============================================================================
export function buildEstimateHtml(est = {}, settings = {}) {
  const hdr = getCounterShopHeader(settings);
  const estNo = est.estimate_no || 'EST';
  const dateStr = String(est.created_at || new Date().toISOString()).slice(0, 10);
  const custName = esc(est.customer?.shop_name || est.customer_name || 'Walk-in');
  const lines = Array.isArray(est.items) ? est.items : [];

  const rowsHtml = lines
    .map((l, idx) => {
      const qty = num(l.qty, 1);
      const rate = num(l.unit_price, 0);
      const amt = l.netLine !== undefined ? num(l.netLine) : qty * rate;
      return `
      <tr>
        <td class="left">${idx + 1}. ${esc(l.name || l.product_name || 'Item')}</td>
        <td class="qty">${qty}</td>
        <td class="num">${money(rate)}</td>
        <td class="num bold">${money(amt)}</td>
      </tr>`;
    })
    .join('');

  const netTotal = num(
    est.net_amount ?? est.netPayable,
    lines.reduce((s, l) => s + num(l.netLine, num(l.qty) * num(l.unit_price)), 0)
  );

  const body = `
    <div class="center">
      <div class="shop-name">${esc(hdr.shopName)}</div>
      <div class="doc-badge">Quotation / Estimate</div>
      <div class="tagline">Not a Tax Invoice — Valid for 3 days</div>
    </div>
    <hr class="rule" />
    <table class="meta-table">
      <tr>
        <td style="width:55%;"><strong>Est No:</strong> ${esc(estNo)}</td>
        <td class="right" style="width:45%;"><strong>Date:</strong> ${esc(dateStr)}</td>
      </tr>
      <tr><td colspan="2"><strong>Party:</strong> ${custName}</td></tr>
    </table>
    <table class="items-table" style="margin-top:3px;">
      <thead>
        <tr>
          <th class="left" style="width:48%;">Item</th>
          <th class="qty" style="width:12%;">Qty</th>
          <th class="num" style="width:19%;">Rate</th>
          <th class="num" style="width:21%;">Amt</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
    <hr class="rule" />
    <table class="totals-table">
      <tr class="grand-row">
        <td>ESTIMATED TOTAL</td>
        <td class="num">₹${money(netTotal)}</td>
      </tr>
    </table>
    <hr class="rule" />
    <div class="footer">${esc(hdr.footer)}</div>
  `;

  return wrapHtml(`${hdr.shopName} Estimate - ${estNo}`, body);
}

// ============================================================================
// 4. POPUP-SAFE PRINT TRIGGER (Hidden Iframe with Window Fallback)
// ============================================================================
export function triggerPrintHtml(html) {
  try {
    const oldFrame = document.getElementById('vtel-print-frame');
    if (oldFrame) oldFrame.remove();

    const iframe = document.createElement('iframe');
    iframe.id = 'vtel-print-frame';
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    document.body.appendChild(iframe);

    let printed = false;
    const runPrint = () => {
      if (printed) return;
      printed = true;
      try {
        iframe.contentWindow.focus();
        iframe.contentWindow.print();
      } catch {
        const w = window.open('', '_blank', 'width=420,height=640');
        if (w) {
          w.document.open();
          w.document.write(html);
          w.document.close();
          setTimeout(() => { try { w.focus(); w.print(); } catch {} }, 250);
        }
      } finally {
        setTimeout(() => { try { iframe.remove(); } catch {} }, 2500);
      }
    };

    iframe.onload = () => setTimeout(runPrint, 120);
    const doc = iframe.contentWindow.document;
    doc.open();
    doc.write(html);
    doc.close();

    setTimeout(runPrint, 450);
  } catch {
    const win = window.open('', '_blank', 'width=420,height=640');
    if (win) {
      win.document.open();
      win.document.write(html);
      win.document.close();
      setTimeout(() => { try { win.focus(); win.print(); } catch {} }, 250);
    }
  }
}