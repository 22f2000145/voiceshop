import { useState } from 'react';
import { api, newId } from '../api';
import type { Me } from '../App';
import { Button, ErrorText, Field, Modal, rs, toPaise, useAction, useAsync, WhatsAppButton } from '../ui';
import type { Customer } from '../types';

type FullCustomer = Customer & { area: string | null; phone?: string | null; anonymised: boolean };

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
      {adding && <CustomerForm me={me} onClose={() => setAdding(false)} onSaved={() => (setAdding(false), list.reload())} />}
      {open && <Ledger me={me} c={open} onClose={() => (setOpen(null), list.reload())} />}
    </div>
  );
}

/** Add or edit a customer. When adding, owners/managers can type the old udhaar from the paper khata. */
function CustomerForm({ me, edit, onClose, onSaved }: { me: Me; edit?: FullCustomer; onClose: () => void; onSaved: () => void }) {
  const perms = me.current_shop!.permissions;
  const [name, setName] = useState(edit?.name ?? '');
  const [nickname, setNickname] = useState(edit?.nickname ?? '');
  const [phone, setPhone] = useState(edit?.phone?.replace(/^\+91/, '') ?? '');
  const [area, setArea] = useState(edit?.area ?? '');
  const [limit, setLimit] = useState(edit?.credit_limit_paise != null ? String(edit.credit_limit_paise / 100) : '');
  const [opening, setOpening] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const canLimit = perms.includes('customer.credit_limit');
  const canOpening = !edit && perms.includes('customer.edit');
  const save = async () => {
    setErr(null);
    const lim = limit.trim() ? toPaise(limit) : null;
    if (limit.trim() && lim === null) return setErr(new Error('Udhaar limit sahi daalein.'));
    const open = opening.trim() ? toPaise(opening) : null;
    if (opening.trim() && (open === null || open <= 0)) return setErr(new Error('Purana baaki sahi daalein.'));
    const body: Record<string, unknown> = { name: name.trim(), nickname: nickname.trim() || null, area: area.trim() || null };
    if (edit) {
      if ((edit.phone ?? '').replace(/^\+91/, '') !== phone.trim()) body.phone = phone.trim() || null;
      if (canLimit && lim !== edit.credit_limit_paise) body.credit_limit_paise = lim;
    } else {
      if (phone.trim()) body.phone = phone.trim();
      if (canLimit && lim !== null) body.credit_limit_paise = lim;
      if (canOpening && open) body.opening_balance_paise = open;
    }
    setBusy(true);
    try {
      await api(edit ? 'PATCH' : 'POST', edit ? `/customers/${edit.id}` : '/customers', body);
      onSaved();
    } catch (e) { setErr(e); } finally { setBusy(false); }
  };
  return (
    <Modal title={edit ? `${edit.name}: badlo` : 'Naya customer'} onClose={onClose}>
      <Field label="Naam"><input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} /></Field>
      <Field label="Dusra naam (optional), jaise: Pappu"><input value={nickname} maxLength={40} onChange={(e) => setNickname(e.target.value)} /></Field>
      <Field label="Phone (optional)"><input inputMode="tel" value={phone} maxLength={14} onChange={(e) => setPhone(e.target.value)} /></Field>
      <Field label="Gali / mohalla (optional)"><input value={area} maxLength={60} onChange={(e) => setArea(e.target.value)} /></Field>
      {canLimit && <Field label="Udhaar limit ₹"><input inputMode="decimal" value={limit} onChange={(e) => setLimit(e.target.value)} /></Field>}
      {canOpening && (
        <Field label="Purana baaki ₹ (paper khata se, optional)">
          <input inputMode="decimal" value={opening} onChange={(e) => setOpening(e.target.value)} placeholder="0" />
        </Field>
      )}
      {!edit && <p className="muted small">Customer se poochh kar hi number likhein. Unke kehne par aap unka data mita sakte hain.</p>}
      <ErrorText error={err} />
      <Button big disabled={!name.trim() || busy} onClick={save}>Save</Button>
    </Modal>
  );
}

function OpeningBalance({ c, onDone }: { c: Customer; onDone: () => void }) {
  const [amt, setAmt] = useState('');
  const [confirm, setConfirm] = useState<number | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const act = useAction();
  return (
    <div className="subcard">
      <p className="small"><strong>Purana baaki</strong> (paper khata se). Sirf ek baar daal sakte hain.</p>
      {confirm === null ? (
        <div className="row">
          <input inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value)} placeholder="₹" aria-label="Opening balance" />
          <Button kind="ghost" onClick={() => { const p = toPaise(amt); if (p && p > 0) { setErr(null); setConfirm(p); } else setErr(new Error('Raqam sahi daalein.')); }}>Daalo</Button>
        </div>
      ) : (
        <div className="warn">
          <p>{c.name} ka purana baaki {rs(confirm)}? Baad mein badal nahi sakte.</p>
          <div className="row">
            <Button disabled={act.busy} onClick={() => void act.run(async (client_id) => {
              await api('POST', `/customers/${c.id}/opening`, { client_id, amount_paise: confirm });
              onDone();
            }, (e) => { setErr(e); if (e) setConfirm(null); })}>Haan, sahi hai</Button>
            <Button kind="ghost" onClick={() => setConfirm(null)}>Nahi</Button>
          </div>
        </div>
      )}
      <ErrorText error={err} />
    </div>
  );
}

function Ledger({ me, c, onClose }: { me: Me; c: Customer; onClose: () => void }) {
  const perms = me.current_shop!.permissions;
  const data = useAsync(() => api('GET', `/customers/${c.id}/ledger`), [c.id]);
  const [editing, setEditing] = useState<FullCustomer | null>(null);
  const [name, setName] = useState(c.name);
  const canEdit = perms.includes('customer.edit');
  const hasOpening = data.data?.entries.some((e: any) => e.is_opening);
  const [amt, setAmt] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const [confirm, setConfirm] = useState<number | null>(null);
  const [paid, setPaid] = useState<string | null>(null);
  const pay = useAction();
  const erase = useAction();
  const bal = data.data?.customer.balance_paise ?? c.balance_paise;
  const shop = me.current_shop!.name;
  const statement = `${shop}\n${name} ji, aapka baaki: ${rs(bal)}.\nDhanyavaad.`;
  return (
    <Modal title={name} onClose={onClose}>
      <p className="big-text">Baaki: {rs(bal)}</p>
      {canEdit && !data.data?.customer.anonymised && (
        <Button kind="ghost" onClick={async () => {
          try { setEditing((await api<{ customer: FullCustomer }>('GET', `/customers/${c.id}`)).customer); } catch (e) { setErr(e); }
        }}>Naam / phone badlo</Button>
      )}
      {canEdit && data.data && !hasOpening && !data.data.customer.anonymised && <OpeningBalance c={c} onDone={data.reload} />}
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
            <Button disabled={pay.busy} onClick={() => void pay.run(async (client_id) => {
              const r = await api<{ payment_id: string }>('POST', `/customers/${c.id}/payments`, { client_id, amount_paise: confirm, mode: 'cash' });
              setConfirm(null); setAmt(''); setPaid(r.payment_id); data.reload();
            }, setErr)}>Haan</Button>
            <Button kind="ghost" onClick={() => setConfirm(null)}>Nahi</Button>
          </div>
        </div>
      )}
      <ErrorText error={err} />
      {paid && <WhatsAppButton kind="primary" path={`/whatsapp/customers/${c.id}/payments/${paid}`} refresh={bal} label="Jama ki raseed WhatsApp karo" />}
      {canEdit && bal > 0 && <WhatsAppButton path={`/whatsapp/customers/${c.id}/reminder`} refresh={bal} label="Udhaar yaad dilao" />}
      {!canEdit && <a className="btn ghost" href={`https://wa.me/?text=${encodeURIComponent(statement)}`} target="_blank" rel="noopener noreferrer">WhatsApp statement</a>}
      <div className="ledger">
        {data.data?.entries.map((e: any) => (
          <div key={e.id} className="line">
            <span className="small">{new Date(e.occurred_at).toLocaleDateString('en-IN')} {e.invoice_no ?? e.note ?? ''} {e.is_opening && <span className="tag">purana</span>}</span>
            <span className={e.kind === 'debit' ? 'warn' : 'ok'}>{e.kind === 'debit' ? '+' : '−'}{rs(e.amount_paise)}</span>
          </div>
        ))}
      </div>
      {me.current_shop!.role === 'owner' && !data.data?.customer.anonymised && (
        <Button kind="danger" disabled={erase.busy} onClick={() => {
          if (!window.confirm(`${name} ka naam aur phone mita dein? Hisaab ki raqam rahegi.`)) return;
          void erase.run(async () => { await api('POST', `/customers/${c.id}/erase`); onClose(); }, setErr);
        }}>Customer ka data mitao</Button>
      )}
      {editing && (
        <CustomerForm me={me} edit={editing} onClose={() => setEditing(null)} onSaved={async () => {
          setEditing(null);
          data.reload();
          try { setName((await api<{ customer: FullCustomer }>('GET', `/customers/${c.id}`)).customer.name); } catch { /* list refresh on close covers it */ }
        }} />
      )}
    </Modal>
  );
}
