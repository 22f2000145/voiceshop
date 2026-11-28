// Payment: cash (with change), UPI QR for the exact amount, card, or udhaar (credit-limit check, owner override).
import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { api, ApiError, newId } from '../../api';
import { Button, ErrorText, Field, Modal, rs, toPaise } from '../../ui';
import type { Customer } from '../../types';
import type { Draft } from './draft';

export type PayMode = 'cash' | 'upi' | 'card' | 'credit';
export interface PayWith { mode: PayMode; tenderedPaise?: number }

export function PaySheet(p: {
  total: number; draft: Draft; customers: Customer[]; shop: any; want?: PayWith | null; onCustomer: (id: string | null) => void; onClose: () => void; onDone: (r: any) => void;
}) {
  const [mode, setMode] = useState<PayMode>(p.want?.mode ?? 'cash');
  const [tendered, setTendered] = useState(p.want?.tenderedPaise ? String(p.want.tenderedPaise / 100) : '');
  const [qr, setQr] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [limitHit, setLimitHit] = useState<any>(null);
  const clientId = useRef(newId());
  // a spoken "UPI se" / "udhaar mein" / "500 diye" picks the mode, also while the sheet is already open
  useEffect(() => {
    if (!p.want) return;
    setMode(p.want.mode);
    if (p.want.tenderedPaise) setTendered(String(p.want.tenderedPaise / 100));
  }, [p.want]);
  useEffect(() => {
    if (mode !== 'upi' || !p.shop?.upi_vpa) return setQr(null);
    if (!/^[A-Za-z0-9._-]{2,}@[A-Za-z0-9.-]{2,}$/.test(p.shop.upi_vpa)) return setQr(null);
    const q = new URLSearchParams({ pa: p.shop.upi_vpa, pn: String(p.shop.name).slice(0, 40), am: (p.total / 100).toFixed(2), cu: 'INR' });
    QRCode.toDataURL(`upi://pay?${q.toString()}`, { margin: 1, width: 240 }).then(setQr, () => setQr(null));
  }, [mode, p.total, p.shop]);

  const tenderPaise = toPaise(tendered);
  const submit = async (override = false) => {
    setErr(null);
    setBusy(true);
    try {
      const body: any = {
        client_id: clientId.current,
        customer_id: p.draft.customer_id,
        lines: p.draft.lines.map((l) => ({ item_id: l.item_id, qty_milli: l.qty_milli, ...(l.price_paise !== l.list_price_paise ? { unit_price_paise: l.price_paise } : {}) })),
        ...(p.draft.discount_paise ? { discount_paise: p.draft.discount_paise } : {}),
        payments: [{ mode, amount_paise: p.total, ...(mode === 'cash' && tenderPaise && tenderPaise >= p.total ? { tendered_paise: tenderPaise } : {}) }],
        ...(override ? { override_credit_limit: true } : {}),
      };
      const r = await api('POST', '/bills', body);
      if (mode === 'upi') {
        const pay = r.bill.payments[0];
        r.upi_payment_id = pay.id;
      }
      p.onDone(r);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'CREDIT_LIMIT') setLimitHit(e.data);
      else setErr(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Payment ${rs(p.total)}`} onClose={p.onClose}>
      <div className="seg">
        {(['cash', 'upi', 'card', 'credit'] as const).map((m) => (
          <button key={m} className={mode === m ? 'on' : ''} onClick={() => setMode(m)}>{m === 'credit' ? 'Udhaar' : m.toUpperCase()}</button>
        ))}
      </div>
      {mode === 'cash' && (
        <>
          <Field label="Kitne diye (₹)"><input inputMode="decimal" value={tendered} onChange={(e) => setTendered(e.target.value)} /></Field>
          {tenderPaise !== null && tenderPaise >= p.total && <p className="big-text">Wapas: {rs(tenderPaise - p.total)}</p>}
        </>
      )}
      {mode === 'upi' && (
        <>
          {qr ? <img src={qr} alt={`UPI QR for ${rs(p.total)}`} className="qr" /> : <p className="muted">UPI ID set nahi hai (More → Dukaan).</p>}
          {p.shop?.upi_vpa && <p className="small">To: <strong>{p.shop.upi_vpa}</strong></p>}
          <p className="warn small">Customer ka screenshot proof nahi hai. Apne UPI app / soundbox mein paisa aaya, tabhi “Received” dabayein.</p>
        </>
      )}
      {mode === 'credit' && (
        <Field label="Customer">
          <select value={p.draft.customer_id ?? ''} onChange={(e) => p.onCustomer(e.target.value || null)}>
            <option value="">— chuniye —</option>
            {p.customers.map((c) => <option key={c.id} value={c.id}>{c.name} ({rs(c.balance_paise)})</option>)}
          </select>
        </Field>
      )}
      {mode === 'credit' && p.draft.customer_id && (() => {
        const c = p.customers.find((x) => x.id === p.draft.customer_id)!;
        return <p>Purana {rs(c.balance_paise)} + yeh bill {rs(p.total)} = <strong>{rs(c.balance_paise + p.total)}</strong></p>;
      })()}
      {limitHit && (
        <div className="warn">
          <p>Credit limit {rs(limitHit.limit_paise)} se zyada ho jayega ({rs(limitHit.new_balance_paise)}).</p>
          <Button kind="danger" onClick={() => void submit(true)}>Malik ke PIN se aage badho</Button>
        </div>
      )}
      <ErrorText error={err} />
      <Button big disabled={busy || (mode === 'credit' && !p.draft.customer_id)} onClick={() => void submit()}>
        {mode === 'upi' ? 'Received ✓' : 'Bill pakka karo'}
      </Button>
    </Modal>
  );
}
