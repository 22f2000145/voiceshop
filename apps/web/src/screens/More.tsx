import { useState } from 'react';
import { api } from '../api';
import type { Me } from '../App';
import SupplierBills from './SupplierBills';
import { Button, ErrorText, Field, Modal, PinPad, qtyText, rs, toPaise, useAction, useAsync } from '../ui';

type Section = null | 'shop' | 'bills' | 'purchases' | 'expenses' | 'staff' | 'devices' | 'audit' | 'data';

export default function More({ me, reload, switchShop, onLogout }: { me: Me; reload: () => void; switchShop: (id: string | null) => void; onLogout: () => void }) {
  const [sec, setSec] = useState<Section>(null);
  const s = me.current_shop!;
  const owner = s.role === 'owner';
  const items: Array<[Section, string, boolean]> = [
    ['bills', 'Bills, wapsi, void', true],
    ['purchases', 'Wholesaler ke bill', s.permissions.includes('stock.in') && s.permissions.includes('cost.view')],
    ['expenses', 'Kharcha', true],
    ['shop', 'Dukaan settings', s.permissions.includes('shop.edit') || owner],
    ['staff', 'Staff', owner],
    ['devices', 'Mere devices', true],
    ['audit', 'Activity log', s.permissions.includes('audit.view')],
    ['data', 'Data export / account', owner],
  ];
  return (
    <div className="screen">
      {me.pending_devices.length > 0 && (
        <div className="warn">
          Naya device login karna chahta hai! Agar yeh aap nahi hain, “Mere devices” mein jaakar block karein.
        </div>
      )}
      {!sec && (
        <>
          {items.filter((x) => x[2]).map(([k, l]) => <button key={k} className="list-row" onClick={() => setSec(k)}>{l} ›</button>)}
          {me.shops.length > 1 && <Button kind="ghost" onClick={() => switchShop(null)}>Dukaan badlo</Button>}
          <Button kind="ghost" onClick={onLogout}>Logout</Button>
          <p className="muted small">Signed in as {me.user.phone_masked} · {s.role}</p>
        </>
      )}
      {sec && <Button kind="ghost" onClick={() => setSec(null)}>‹ Back</Button>}
      {sec === 'shop' && <ShopSettings me={me} reload={reload} />}
      {sec === 'bills' && <Bills me={me} />}
      {sec === 'purchases' && <SupplierBills />}
      {sec === 'expenses' && <Expenses />}
      {sec === 'staff' && <Staff />}
      {sec === 'devices' && <Devices me={me} />}
      {sec === 'audit' && <Audit />}
      {sec === 'data' && <DataSection />}
    </div>
  );
}

function ShopSettings({ me, reload }: { me: Me; reload: () => void }) {
  const d = useAsync(() => api('GET', '/shops/current'), []);
  const [err, setErr] = useState<unknown>(null);
  const [msg, setMsg] = useState('');
  const shop = d.data?.shop;
  const [form, setForm] = useState<any>(null);
  if (shop && !form) setForm({ name: shop.name, address: shop.address ?? '', bill_footer: shop.bill_footer ?? '', upi: shop.upi_vpa ?? '', ...shop.settings });
  if (!form) return <ErrorText error={d.error} />;
  const set = (k: string, v: unknown) => setForm({ ...form, [k]: v });
  return (
    <div>
      <Field label="Naam"><input value={form.name} maxLength={60} onChange={(e) => set('name', e.target.value)} /></Field>
      <Field label="Pata"><input value={form.address} maxLength={200} onChange={(e) => set('address', e.target.value)} /></Field>
      <Field label="Bill ke neeche"><input value={form.bill_footer} maxLength={120} onChange={(e) => set('bill_footer', e.target.value)} /></Field>
      <label className="check"><input type="checkbox" checked={form.round_off} onChange={(e) => set('round_off', e.target.checked)} /> Rupaye mein round off</label>
      <label className="check"><input type="checkbox" checked={form.speak_replies} onChange={(e) => set('speak_replies', e.target.checked)} /> Jawab bol kar sunao</label>
      {me.current_shop!.role === 'owner' && (
        <label className="check"><input type="checkbox" checked={form.ai_enabled} onChange={(e) => set('ai_enabled', e.target.checked)} />
          <span>AI madad. Samajh na aane wali baat, report ke sawaal, aur supplier bill ki photo bahar ki AI company ko bheji jaati hai. Customer list aur bikri nahi bheji jaati.</span></label>
      )}
      <Field label="Bhasha (voice)">
        <select value={form.language} onChange={(e) => set('language', e.target.value)}>
          <option value="hinglish">Hinglish</option><option value="hi">Hindi</option><option value="en">English</option>
        </select>
      </Field>
      <Field label="Staff discount limit (%)"><input inputMode="numeric" value={form.discount_limit_bp / 100} onChange={(e) => set('discount_limit_bp', Math.round(Number(e.target.value) * 100) || 0)} /></Field>
      <ErrorText error={err} />
      {msg && <p className="ok">{msg}</p>}
      <Button onClick={async () => {
        setErr(null);
        try {
          await api('PATCH', '/shops/current', {
            name: form.name, address: form.address || null, bill_footer: form.bill_footer || null,
            settings: { round_off: form.round_off, speak_replies: form.speak_replies, language: form.language, discount_limit_bp: form.discount_limit_bp, ...(me.current_shop!.role === 'owner' ? { ai_enabled: form.ai_enabled } : {}) },
          });
          setMsg('Save ho gaya');
          reload();
        } catch (e) { setErr(e); }
      }}>Save</Button>
      {me.current_shop!.role === 'owner' && (
        <>
          <hr />
          <Field label="UPI ID (badalne par PIN lagega)"><input value={form.upi} maxLength={60} onChange={(e) => set('upi', e.target.value.trim())} /></Field>
          <Button kind="danger" onClick={async () => {
            setErr(null);
            try { await api('PUT', '/shops/current/payment-settings', { upi_vpa: form.upi || null }); setMsg('UPI ID badal diya'); } catch (e) { setErr(e); }
          }}>UPI ID save karo</Button>
          <Button kind="ghost" onClick={async () => { try { const r = await api('DELETE', '/shops/current/example-data'); setMsg(`${r.items_removed} example item hataye`); } catch (e) { setErr(e); } }}>Example data hatao</Button>
        </>
      )}
    </div>
  );
}

function Bills({ me }: { me: Me }) {
  const [q, setQ] = useState('');
  const list = useAsync(() => api('GET', `/bills?limit=50${q ? `&q=${encodeURIComponent(q)}` : ''}`), [q]);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div>
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Bill no. ya customer" aria-label="Search bills" maxLength={60} />
      {list.data?.bills.map((b: any) => (
        <button key={b.id} className="list-row" onClick={() => setOpen(b.id)}>
          <div><strong>{b.invoice_no}</strong> {b.status === 'void' && <span className="tag warn">void</span>} {b.doc === 'credit_note' && <span className="tag">wapsi</span>}
            <div className="muted small">{new Date(b.completed_at).toLocaleString('en-IN')} {b.customer_name ?? ''} {b.modes ?? ''}</div></div>
          <span>{rs(b.total_paise)}</span>
        </button>
      ))}
      {open && <BillDetail me={me} id={open} onClose={() => (setOpen(null), list.reload())} />}
    </div>
  );
}

function BillDetail({ me, id, onClose }: { me: Me; id: string; onClose: () => void }) {
  const d = useAsync(() => api('GET', `/bills/${id}`), [id]);
  const [ret, setRet] = useState<Record<string, string>>({});
  const [mode, setMode] = useState<'cash' | 'upi' | 'credit'>('cash');
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const act = useAction();
  const b = d.data?.bill;
  const s = me.current_shop!;
  const canReturn = s.permissions.includes('bill.return') || s.pin_permissions.includes('bill.return');
  const canVoid = s.pin_permissions.includes('bill.void');
  const returned = new Map<string, number>((d.data?.returned ?? []).map((r: any) => [r.orig_line_id, Number(r.qty)]));
  return (
    <Modal title={b?.invoice_no ?? 'Bill'} onClose={onClose}>
      {b && (
        <>
          {b.lines.map((l: any) => (
            <div className="line" key={l.id}>
              <span>{l.item_name} × {qtyText(l.qty_milli, l.unit)}{returned.get(l.id) ? ` (wapas ${qtyText(returned.get(l.id)!, l.unit)})` : ''}</span>
              <span>{rs(l.line_total_paise)}</span>
              {canReturn && b.status === 'completed' && b.doc !== 'credit_note' && (
                <input className="tiny" inputMode="decimal" placeholder="wapas" aria-label={`Return quantity for ${l.item_name}`} value={ret[l.id] ?? ''} onChange={(e) => setRet({ ...ret, [l.id]: e.target.value })} />
              )}
            </div>
          ))}
          <div className="line total"><span>Total</span><span>{rs(b.total_paise)}</span></div>
          {b.status === 'void' && <p className="warn">Void: {b.void_reason}</p>}
          {canReturn && b.status === 'completed' && b.doc !== 'credit_note' && (
            <>
              <div className="seg">
                {(['cash', 'upi', 'credit'] as const).map((m) => <button key={m} className={mode === m ? 'on' : ''} onClick={() => setMode(m)}>{m === 'credit' ? 'Khaate mein' : m}</button>)}
              </div>
              <Button disabled={act.busy} onClick={() => {
                const lines = Object.entries(ret).map(([bill_line_id, v]) => ({ bill_line_id, qty_milli: Math.round(Number(v) * 1000) })).filter((x) => x.qty_milli > 0);
                if (!lines.length) return setErr(new Error('Wapas quantity daalein.'));
                void act.run(async (client_id) => {
                  const r = await api('POST', `/bills/${id}/returns`, { client_id, lines, refund_mode: mode });
                  window.alert(`Wapas dena: ${rs(r.refund_paise)}`);
                  onClose();
                }, setErr);
              }}>Wapsi karo</Button>
            </>
          )}
          {canVoid && b.status === 'completed' && b.doc !== 'credit_note' && (
            <>
              <Field label="Void ka kaaran"><input value={reason} maxLength={120} onChange={(e) => setReason(e.target.value)} /></Field>
              <Button kind="danger" disabled={act.busy || reason.trim().length < 3} onClick={() => void act.run(async () => {
                await api('POST', `/bills/${id}/void`, { reason });
                onClose();
              }, setErr)}>Bill void karo (PIN)</Button>
            </>
          )}
          <ErrorText error={err} />
        </>
      )}
    </Modal>
  );
}

function Expenses() {
  const list = useAsync(() => api('GET', '/expenses?limit=50'), []);
  const [cat, setCat] = useState('tea_snacks');
  const [amt, setAmt] = useState('');
  const [note, setNote] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const act = useAction();
  return (
    <div>
      <div className="row">
        <select value={cat} onChange={(e) => setCat(e.target.value)} aria-label="Category">
          {[['rent', 'Kiraya'], ['electricity', 'Bijli'], ['salary', 'Salary'], ['transport', 'Bhada'], ['tea_snacks', 'Chai-pani'], ['repair', 'Repair'], ['other', 'Other']].map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
        <input inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value)} placeholder="₹" aria-label="Amount" />
      </div>
      <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note" maxLength={120} aria-label="Note" />
      <ErrorText error={err} />
      <Button disabled={act.busy} onClick={() => {
        const p = toPaise(amt);
        if (!p) return setErr(new Error('Raqam sahi daalein.'));
        void act.run(async (client_id) => {
          await api('POST', '/expenses', { client_id, category: cat, amount_paise: p, note: note || null });
          setAmt(''); setNote(''); list.reload();
        }, setErr);
      }}>Add</Button>
      {list.data?.expenses.map((e: any) => <div className="line" key={e.id}><span>{e.category} {e.note ?? ''}</span><span>{rs(e.amount_paise)}</span></div>)}
    </div>
  );
}

function Staff() {
  const list = useAsync(() => api('GET', '/members'), []);
  const [phone, setPhone] = useState('');
  const [name, setName] = useState('');
  const [role, setRole] = useState<'staff' | 'manager'>('staff');
  const [err, setErr] = useState<unknown>(null);
  const act = useAction();
  return (
    <div>
      {list.data?.members.map((m: any) => (
        <div className="line" key={m.user_id}>
          <span>{m.name ?? m.role} · {m.phone_masked} · {m.role} {m.status !== 'active' && `(${m.status})`}</span>
          {m.role !== 'owner' && (
            <span className="row">
              <Button kind="ghost" onClick={async () => { try { await api('PATCH', `/members/${m.user_id}`, { status: m.status === 'active' ? 'suspended' : 'active' }); list.reload(); } catch (e) { setErr(e); } }}>{m.status === 'active' ? 'Rok do' : 'Chalu'}</Button>
              <Button kind="danger" onClick={async () => { if (!window.confirm('Hatayein?')) return; try { await api('DELETE', `/members/${m.user_id}`); list.reload(); } catch (e) { setErr(e); } }}>Hatao</Button>
            </span>
          )}
        </div>
      ))}
      <h3>Staff jodo</h3>
      <Field label="Phone"><input inputMode="tel" value={phone} maxLength={14} onChange={(e) => setPhone(e.target.value)} /></Field>
      <Field label="Naam"><input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} /></Field>
      <div className="seg">
        <button className={role === 'staff' ? 'on' : ''} onClick={() => setRole('staff')}>Staff</button>
        <button className={role === 'manager' ? 'on' : ''} onClick={() => setRole('manager')}>Manager</button>
      </div>
      <ErrorText error={err} />
      <Button disabled={act.busy} onClick={() => void act.run(async () => {
        await api('POST', '/members', { phone, role, name: name || null });
        setPhone(''); setName(''); list.reload();
      }, setErr)}>Add (PIN)</Button>
      <p className="muted small">Staff apne phone par apne OTP se login karenge.</p>
    </div>
  );
}

function Devices({ me }: { me: Me }) {
  const list = useAsync(() => api('GET', '/auth/devices'), []);
  const [act, setAct] = useState<{ id: string; kind: 'approve' | 'revoke' } | null>(null);
  const [err, setErr] = useState<unknown>(null);
  return (
    <div>
      {list.data?.devices.map((d: any) => (
        <div className="line" key={d.id}>
          <span>{d.label ?? 'Device'} {d.current && '(yeh)'} · {d.revoked_at ? 'blocked' : d.approved_at ? 'active' : 'waiting'}
            <span className="muted small"> {new Date(d.created_at).toLocaleDateString('en-IN')}</span></span>
          {!d.revoked_at && (
            <span className="row">
              {!d.approved_at && <Button onClick={() => setAct({ id: d.id, kind: 'approve' })}>Approve</Button>}
              <Button kind="danger" onClick={() => setAct({ id: d.id, kind: 'revoke' })}>Block</Button>
            </span>
          )}
        </div>
      ))}
      <ErrorText error={err} />
      {act && (
        <PinPad title={act.kind === 'approve' ? 'Approve — apna PIN' : 'Block — apna PIN'} onDone={async (pin) => {
          const a = act;
          setAct(null);
          if (!pin) return;
          try { await api('POST', `/auth/devices/${a.id}/${a.kind}`, { pin }); list.reload(); } catch (e) { setErr(e); }
        }} />
      )}
      <p className="muted small">Device id: {me.device_id.slice(0, 8)}</p>
    </div>
  );
}

function Audit() {
  const list = useAsync(() => api('GET', '/audit?limit=100'), []);
  const v = useAsync(() => api('GET', '/audit/verify'), []);
  return (
    <div>
      {v.data && <p className={v.data.ok ? 'ok' : 'warn'}>{v.data.ok ? `Log sahi hai (${v.data.entries} entries, chain verified)` : `Log mein chhed-chhaad! Entry #${v.data.first_bad_id}`}</p>}
      {list.data?.entries.map((e: any) => (
        <div className="line" key={e.id}>
          <span className="small">{new Date(e.at).toLocaleString('en-IN')} · {e.action}{e.approved_by ? ' · PIN' : ''}</span>
        </div>
      ))}
    </div>
  );
}

function DataSection() {
  const [err, setErr] = useState<unknown>(null);
  const [msg, setMsg] = useState('');
  const download = async (entity: string) => {
    setErr(null);
    try {
      const csv = await api<string>('GET', `/exports/${entity}`);
      const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `voiceshop-${entity}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (e) { setErr(e); }
  };
  return (
    <div>
      <h3>CSV export (har export par PIN)</h3>
      <div className="seg wrap">
        {['items', 'customers', 'bills', 'bill_lines', 'payments', 'ledger', 'expenses', 'stock_movements'].map((e) => <button key={e} onClick={() => void download(e)}>{e}</button>)}
      </div>
      <hr />
      <h3>Account delete</h3>
      <p className="muted small">7 din baad aapka aur customers ka personal data mit jayega. GST kanoon ke liye bill ki raqam ~8 saal rakhi jaati hai.</p>
      <div className="row">
        <Button kind="danger" onClick={async () => { if (!window.confirm('Pakka?')) return; try { const r = await api('POST', '/privacy/delete-account'); setMsg(`Delete hoga: ${new Date(r.erase_after).toLocaleDateString('en-IN')}`); } catch (e) { setErr(e); } }}>Delete account</Button>
        <Button kind="ghost" onClick={async () => { try { await api('DELETE', '/privacy/delete-account'); setMsg('Delete request cancel'); } catch (e) { setErr(e); } }}>Cancel request</Button>
      </div>
      {msg && <p>{msg}</p>}
      <ErrorText error={err} />
    </div>
  );
}

