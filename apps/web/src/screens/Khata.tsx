import { useState } from 'react';
import { api, newId } from '../api';
import type { Me } from '../App';
import { Button, ErrorText, Field, Modal, rs, toPaise, useAsync } from '../ui';
import type { Customer } from './Billing';

export default function Khata({ me }: { me: Me }) {
  const perms = me.current_shop!.permissions;
  const [q, setQ] = useState('');
  const list = useAsync(() => api<{ customers: Customer[] }>('GET', `/customers${q ? `?q=${encodeURIComponent(q)}` : ''}`), [q]);
  const [open, setOpen] = useState<Customer | null>(null);
  const [adding, setAdding] = useState(false);
  const total = list.data?.customers.reduce((s, c) => s + Math.max(0, c.balance_paise), 0) ?? 0;
  return (
    <div className="screen">
      <div className="row">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Customer dhoondo" aria-label="Search customers" maxLength={60} />
        {perms.includes('customer.create') && <Button onClick={() => setAdding(true)}>+ Naya</Button>}
      </div>
      <p>Kul udhaar: <strong>{rs(total)}</strong></p>
      <ErrorText error={list.error} />
      {list.data?.customers.map((c) => (
        <button key={c.id} className="list-row" onClick={() => setOpen(c)}>
          <div><strong>{c.name}</strong><div className="muted small">{c.phone_masked ?? ''}</div></div>
          <div className={c.balance_paise > 0 ? 'warn' : 'muted'}>{rs(c.balance_paise)}</div>
        </button>
      ))}
      {adding && <AddCustomer me={me} onClose={() => setAdding(false)} onSaved={() => (setAdding(false), list.reload())} />}
      {open && <Ledger me={me} c={open} onClose={() => (setOpen(null), list.reload())} />}
    </div>
  );
}

function AddCustomer({ me, onClose, onSaved }: { me: Me; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [limit, setLimit] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const canLimit = me.current_shop!.permissions.includes('customer.credit_limit');
  return (
    <Modal title="Naya customer" onClose={onClose}>
      <Field label="Naam"><input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} /></Field>
      <Field label="Phone (optional)"><input inputMode="tel" value={phone} maxLength={14} onChange={(e) => setPhone(e.target.value)} /></Field>
      {canLimit && <Field label="Udhaar limit ₹"><input inputMode="decimal" value={limit} onChange={(e) => setLimit(e.target.value)} /></Field>}
      <p className="muted small">Customer se poochh kar hi number likhein. Unke kehne par aap unka data mita sakte hain.</p>
      <ErrorText error={err} />
      <Button big disabled={!name.trim()} onClick={async () => {
        try {
          await api('POST', '/customers', { name, ...(phone ? { phone } : {}), ...(canLimit && limit ? { credit_limit_paise: toPaise(limit) } : {}) });
          onSaved();
        } catch (e) { setErr(e); }
      }}>Save</Button>
    </Modal>
  );
}

function Ledger({ me, c, onClose }: { me: Me; c: Customer; onClose: () => void }) {
  const perms = me.current_shop!.permissions;
  const data = useAsync(() => api('GET', `/customers/${c.id}/ledger`), [c.id]);
  const [amt, setAmt] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const [confirm, setConfirm] = useState<number | null>(null);
  const bal = data.data?.customer.balance_paise ?? c.balance_paise;
  const shop = me.current_shop!.name;
  const statement = `${shop}\n${c.name} ji, aapka baaki: ${rs(bal)}.\nDhanyavaad.`;
  return (
    <Modal title={c.name} onClose={onClose}>
      <p className="big-text">Baaki: {rs(bal)}</p>
      {perms.includes('khata.payment') && (
        <div className="row">
          <input inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value)} placeholder="Jama ₹" aria-label="Payment amount" />
          <Button onClick={() => { const p = toPaise(amt); if (p && p > 0) setConfirm(p); }}>Jama</Button>
        </div>
      )}
      {confirm !== null && (
        <div className="warn">
          <p>{rs(confirm)} mile? Purana {rs(bal)} → naya {rs(bal - confirm)}</p>
          <div className="row">
            <Button onClick={async () => {
              try { await api('POST', `/customers/${c.id}/payments`, { client_id: newId(), amount_paise: confirm, mode: 'cash' }); setConfirm(null); setAmt(''); data.reload(); } catch (e) { setErr(e); }
            }}>Haan</Button>
            <Button kind="ghost" onClick={() => setConfirm(null)}>Nahi</Button>
          </div>
        </div>
      )}
      <ErrorText error={err} />
      <a className="btn ghost" href={`https://wa.me/?text=${encodeURIComponent(statement)}`} target="_blank" rel="noopener noreferrer">WhatsApp statement</a>
      <div className="ledger">
        {data.data?.entries.map((e: any) => (
          <div key={e.id} className="line">
            <span className="small">{new Date(e.occurred_at).toLocaleDateString('en-IN')} {e.invoice_no ?? e.note ?? ''}</span>
            <span className={e.kind === 'debit' ? 'warn' : 'ok'}>{e.kind === 'debit' ? '+' : '−'}{rs(e.amount_paise)}</span>
          </div>
        ))}
      </div>
      {me.current_shop!.role === 'owner' && !data.data?.customer.anonymised && (
        <Button kind="danger" onClick={async () => {
          if (!window.confirm(`${c.name} ka naam aur phone mita dein? Hisaab ki raqam rahegi.`)) return;
          try { await api('POST', `/customers/${c.id}/erase`); onClose(); } catch (e) { setErr(e); }
        }}>Customer ka data mitao</Button>
      )}
    </Modal>
  );
}
