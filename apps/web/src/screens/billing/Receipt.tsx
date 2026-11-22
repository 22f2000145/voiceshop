// Receipt after a completed bill: print / PDF, WhatsApp, next bill.
import { useEffect, useState } from 'react';
import { api } from '../../api';
import { Button, qtyText, rs, WhatsAppButton } from '../../ui';

export function Receipt({ done, shop, onNew }: { done: any; shop: any; onNew: () => void }) {
  const b = done.bill;
  const [upiOk, setUpiOk] = useState(false);
  useEffect(() => {
    if (done.upi_payment_id) api('POST', `/payments/${done.upi_payment_id}/confirm`, { status: 'confirmed' }).then(() => setUpiOk(true)).catch(() => {});
  }, []);
  return (
    <div className="card receipt">
      <h2>{shop?.name}</h2>
      <p className="muted small">{b.invoice_no} · {new Date(b.completed_at).toLocaleString('en-IN')}</p>
      {b.lines.map((l: any) => (
        <div className="line" key={l.id}><span>{l.item_name} × {qtyText(l.qty_milli, l.unit)}</span><span>{rs(l.line_total_paise)}</span></div>
      ))}
      {b.discount_paise > 0 && <div className="line"><span>Discount</span><span>−{rs(b.discount_paise)}</span></div>}
      {b.round_off_paise !== 0 && <div className="line"><span>Round off</span><span>{rs(b.round_off_paise)}</span></div>}
      <div className="line total"><span>Total</span><span>{rs(b.total_paise)}</span></div>
      {done.change_due_paise > 0 && <p className="big-text">Wapas dena: {rs(done.change_due_paise)}</p>}
      {done.customer_balance_paise !== undefined && <p>Udhaar ab: {rs(done.customer_balance_paise)}</p>}
      {done.upi_payment_id && <p className="small">{upiOk ? 'UPI received ✓' : 'UPI…'}</p>}
      {shop?.bill_footer && <p className="muted small center">{shop.bill_footer}</p>}
      <div className="row no-print">
        <WhatsAppButton path={`/whatsapp/bills/${b.id}`} label="WhatsApp raseed" />
        <Button kind="ghost" onClick={() => window.print()}>Print / PDF</Button>
        <Button onClick={onNew}>Naya bill</Button>
      </div>
    </div>
  );
}
