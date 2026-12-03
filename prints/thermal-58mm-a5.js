// 58mm Repair Bench Adhesive Sticker
export function buildBenchStickerHtml(job) {
  return `
  <div style="width:54mm;font-family:'Courier New',monospace;font-size:11px;color:#000;padding:3px;border:1px solid #000;">
    <div style="font-weight:bold;font-size:13px;border-bottom:1px solid #000;">JOB: ${job.job_no}</div>
    <div>Model: <strong>${job.device_model}</strong></div>
    <div>Lock: ${job.lock_code || 'None'} | Est: ₹${Number(job.estimated_amount || 0).toFixed(0)}</div>
    <div>Fault: ${job.issue_reported}</div>
    <div style="font-size:10px;margin-top:2px;">Cust: ${job.customer_name || ''} (${job.customer_phone || ''})</div>
  </div>`;
}

// A5 Non-GST Pawn Pledge Receipt (148mm x 210mm — Zero GSTIN/Tax fields)
export function buildPawnReceiptA5Html(ticket, shop = {}) {
  return `
  <div style="width:140mm;font-family:Arial,sans-serif;font-size:12px;color:#000;padding:12px;border:2px solid #000;">
    <div style="text-align:center;border-bottom:1px solid #000;padding-bottom:6px;">
      <strong style="font-size:16px;">${shop.shop_name || 'VTEL Pawn Brokers'}</strong><br/>
      <span>${shop.shop_address || ''} | Ph: ${shop.shop_phone || ''}</span><br/>
      ${shop.pawn_license_no ? `<span>License No: ${shop.pawn_license_no}</span><br/>` : ''}
      <strong style="display:inline-block;margin-top:4px;padding:2px 8px;border:1px solid #000;">PAWN PLEDGE RECEIPT</strong>
    </div>
    <div style="display:flex;justify-content:space-between;margin:8px 0;font-weight:bold;">
      <span>Ticket No: ${ticket.ticket_no}</span>
      <span>Pledge Date: ${ticket.pledge_date}</span>
    </div>
    <table style="width:100%;border-collapse:collapse;margin-bottom:8px;" border="1" cellpadding="6">
      <tr>
        <td style="width:50%;vertical-align:top;">
          <strong>Pledger Details:</strong><br/>
          Name: ${ticket.pledger_name}<br/>
          Phone: ${ticket.pledger_phone}<br/>
          ID Ref: ${ticket.pledger_id_proof || 'Verified'}
        </td>
        <td style="width:50%;vertical-align:top;">
          <strong>Pledged Article:</strong><br/>
          ${ticket.item_description}<br/>
          Gross Weight: ${Number(ticket.gross_weight_grams || 0).toFixed(3)} g
        </td>
      </tr>
    </table>
    <div style="border:1px solid #000;padding:8px;background:#f9f9f9;">
      <div><strong>Principal Loan Advanced:</strong> ₹${Number(ticket.principal_amount).toFixed(2)}</div>
      <div><strong>Monthly Interest Rate:</strong> ${Number(ticket.monthly_interest_rate).toFixed(2)}% per month</div>
    </div>
    <div style="display:flex;justify-content:space-between;margin-top:28px;padding-top:6px;">
      <span>_______________________<br/>Pledger Signature / Thumb</span>
      <span style="text-align:right;">_______________________<br/>Authorized Signatory</span>
    </div>
  </div>`;
}