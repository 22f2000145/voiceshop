// Wholesaler bills: photo → saved at once → AI reads it → shopkeeper checks → record + stock + amount owed.
import { useState } from 'react';
import { api, ApiError, newId } from '../api';
import type { Item } from '../types';
import { Button, ErrorText, Field, Modal, rs, toPaise, useAsync } from '../ui';

interface BillRow { id: string; status: 'draft' | 'saved'; supplier_name: string | null; bill_no: string | null; bill_date: string | null; total_paise: number; paid_paise: number; stock_added: boolean; line_count: number; created_at: string }
interface Line { text: string; qty_text?: string | null; item_id: string | null; qty_milli: number | null; total_paise: number | null }
interface Read { supplier_name: string; bill_no: string; bill_date: string | null; total_paise: number | null; lines: Line[] }
type Bill = BillRow & { lines: Line[]; read: Read | null };

const today = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const day = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
const money = (p: number | null) => (p ? String(p / 100) : '');

/** Shrinks to at most 1600 px and re-encodes as JPEG, which also drops location data from the photo. */
async function toJpeg(file: File): Promise<string> {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
  const cv = document.createElement('canvas');
  cv.width = Math.max(1, Math.round(bmp.width * k));
  cv.height = Math.max(1, Math.round(bmp.height * k));
  cv.getContext('2d')!.drawImage(bmp, 0, 0, cv.width, cv.height);
  bmp.close();
  let out = '';
  for (const q of [0.8, 0.65, 0.5]) {
    out = cv.toDataURL('image/jpeg', q).split(',')[1]!;
    if (out.length < 1_800_000) break;
  }
  return out;
}

export default function SupplierBills() {
  const [q, setQ] = useState('');
  const list = useAsync(() => api<{ bills: BillRow[]; due: Array<{ supplier_name: string; due_paise: number }> }>('GET', `/supplier-bills${q ? `?q=${encodeURIComponent(q)}` : ''}`), [q]);
  const status = useAsync(() => api<{ enabled: boolean }>('GET', '/ai/status'), []);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const [open, setOpen] = useState<string | null>(null);

  const readBill = async (id: string) => {
    setBusy('AI bill padh raha hai…');
    try {
      await api('POST', `/ai/supplier-bills/${id}/read`, {});
    } catch {
      setMsg('Photo save hai, par AI abhi padh nahi paya. Khud bhar sakte hain, ya baad mein phir koshish karein.');
    } finally {
      setBusy('');
    }
  };
  const upload = async (file: File) => {
    setErr(null);
    setMsg('');
    setBusy('Photo save ho rahi hai…');
    try {
      const image = await toJpeg(file).catch(() => { throw new Error('Photo nahi khuli. Dusri photo lijiye.'); });
      const r = await api<{ id: string; status: string; already: boolean }>('POST', '/supplier-bills', { image });
      if (r.already) setMsg('Yeh photo pehle se save hai.');
      else if (status.data?.enabled) await readBill(r.id);
      setOpen(r.id);
      list.reload();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy('');
    }
  };
  const due = list.data?.due ?? [];
  return (
    <div>
      <h2>Wholesaler ke bill</h2>
      <label className={`btn primary big ${busy ? 'disabled' : ''}`}>
        {busy || '📷 Bill ki photo lo'}
        <input className="file-input" type="file" accept="image/*" disabled={!!busy} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void upload(f); }} />
      </label>
      {msg && <p className="small" role="status">{msg}</p>}
      <ErrorText error={err ?? list.error} />
      {due.length > 0 && (
        <div className="subcard">
          <strong>Wholesaler ko dena: {rs(due.reduce((s, x) => s + x.due_paise, 0))}</strong>
          {due.slice(0, 5).map((x) => <div className="line" key={x.supplier_name}><span>{x.supplier_name}</span><span>{rs(x.due_paise)}</span></div>)}
        </div>
      )}
      <input value={q} maxLength={60} onChange={(e) => setQ(e.target.value)} placeholder="Wholesaler, bill no. ya item dhoondo" aria-label="Bill dhoondo" />
      {list.data && !list.data.bills.length && <p className="muted">{q ? 'Koi bill nahi mila.' : 'Abhi koi bill nahi. Wholesaler ke bill ki photo lijiye.'}</p>}
      {list.data?.bills.map((b) => (
        <button key={b.id} className="list-row" onClick={() => { setMsg(''); setOpen(b.id); }}>
          <div>
            <strong>{b.supplier_name ?? 'Adhoora bill'}</strong> {b.status === 'draft' && <span className="tag warn">check karna hai</span>}
            <div className="muted small">{b.bill_date ? day(b.bill_date) : new Date(b.created_at).toLocaleDateString('en-IN')}{b.bill_no ? ` · No. ${b.bill_no}` : ''}{b.status === 'saved' ? ` · ${b.line_count} item` : ''}</div>
          </div>
          {b.status === 'saved' && (
            <div className="right">
              <div>{rs(b.total_paise)}</div>
              <div className={`small ${b.paid_paise < b.total_paise ? 'warn' : 'ok'}`}>{b.paid_paise < b.total_paise ? `baaki ${rs(b.total_paise - b.paid_paise)}` : 'chukta'}</div>
            </div>
          )}
        </button>
      ))}
      {open && <BillModal key={open} id={open} canRead={!!status.data?.enabled} reread={readBill} busy={busy} onClose={() => (setOpen(null), list.reload())} />}
    </div>
  );
}

function BillModal({ id, canRead, reread, busy, onClose }: { id: string; canRead: boolean; reread: (id: string) => Promise<void>; busy: string; onClose: () => void }) {
  const d = useAsync(() => api<{ bill: Bill }>('GET', `/supplier-bills/${id}`), [id]);
  const items = useAsync(() => api<{ items: Item[] }>('GET', '/items'), []);
  const bill = d.data?.bill;
  return (
    <Modal title={bill?.status === 'saved' ? bill.supplier_name! : 'Bill check karein'} onClose={onClose}>
      <ErrorText error={d.error ?? items.error} />
      {bill && items.data && (
        <>
          <Photo id={id} />
          {bill.status === 'saved'
            ? <Saved bill={bill} items={items.data.items} onChanged={d.reload} />
            : (
              <>
                {canRead && <Button kind="ghost" disabled={!!busy} onClick={async () => { await reread(id); d.reload(); }}>{busy || (bill.read ? 'AI se phir padhwao' : 'AI se padhwao')}</Button>}
                <Draft key={JSON.stringify(bill.read)} bill={bill} items={items.data.items} onSaved={d.reload} onDiscarded={onClose} />
              </>
            )}
        </>
      )}
    </Modal>
  );
}

function Photo({ id }: { id: string }) {
  const img = useAsync(() => api<{ image: string }>('GET', `/supplier-bills/${id}/image`), [id]);
  const [big, setBig] = useState(false);
  if (!img.data) return <ErrorText error={img.error} />;
  return (
    <button type="button" className={`bill-photo ${big ? 'big' : ''}`} aria-label={big ? 'Photo chhoti karo' : 'Photo badi karo'} onClick={() => setBig(!big)}>
      <img src={`data:image/jpeg;base64,${img.data.image}`} alt="Wholesaler ka bill" />
    </button>
  );
}

function Saved({ bill, items, onChanged }: { bill: Bill; items: Item[]; onChanged: () => void }) {
  const [paid, setPaid] = useState(money(bill.paid_paise));
  const [err, setErr] = useState<unknown>(null);
  const save = async (p: number | null) => {
    setErr(null);
    try {
      if (p === null) throw new Error('Rakam sahi daalein.');
      await api('POST', `/supplier-bills/${bill.id}/paid`, { paid_paise: p });
      setPaid(money(p));
      onChanged();
    } catch (e) {
      setErr(e);
    }
  };
  const due = bill.total_paise - bill.paid_paise;
  return (
    <>
      <p className="small muted">{day(bill.bill_date!)}{bill.bill_no ? ` · Bill no. ${bill.bill_no}` : ''} · {bill.stock_added ? 'Stock mein juda' : 'Sirf record (stock nahi juda)'}</p>
      <table className="bill-table">
        <thead><tr><th>Item</th><th>Kitna</th><th>Rakam</th></tr></thead>
        <tbody>
          {bill.lines.map((l, i) => {
            const it = items.find((x) => x.id === l.item_id);
            return <tr key={i}><td>{l.text}{it && it.name !== l.text && <div className="muted small">{it.name}</div>}</td><td>{l.qty_text || '-'}</td><td>{l.total_paise ? rs(l.total_paise) : '-'}</td></tr>;
          })}
        </tbody>
        <tfoot><tr><th colSpan={2}>Total</th><th>{rs(bill.total_paise)}</th></tr></tfoot>
      </table>
      <p className={due > 0 ? 'warn' : 'ok'}>{due > 0 ? `Baaki: ${rs(due)}` : 'Poora paisa de diya'}</p>
      <Field label="Ab tak kitna diya ₹"><input inputMode="decimal" value={paid} onChange={(e) => setPaid(e.target.value)} /></Field>
      <ErrorText error={err} />
      <div className="row">
        <Button onClick={() => void save(paid.trim() ? toPaise(paid) : 0)}>Save</Button>
        {due > 0 && <Button kind="ghost" onClick={() => void save(bill.total_paise)}>Poora de diya</Button>}
      </div>
    </>
  );
}

interface Row { key: string; text: string; qty_text: string; item_id: string; qty: string; total: string }

function Draft({ bill, items, onSaved, onDiscarded }: { bill: Bill; items: Item[]; onSaved: () => void; onDiscarded: () => void }) {
  const r = bill.read;
  const [supplier, setSupplier] = useState(r?.supplier_name ?? '');
  const [billNo, setBillNo] = useState(r?.bill_no ?? '');
  const [date, setDate] = useState(r?.bill_date ?? today());
  const [total, setTotal] = useState(money(r?.total_paise ?? null));
  const [pay, setPay] = useState<'full' | 'none' | 'part'>('full');
  const [part, setPart] = useState('');
  const [stock, setStock] = useState(true);
  const [rows, setRows] = useState<Row[]>(() => (r?.lines ?? []).map((l) => ({ key: newId(), text: l.text, qty_text: l.qty_text ?? '', item_id: l.item_id ?? '', qty: l.qty_milli ? String(l.qty_milli / 1000) : '', total: money(l.total_paise) })));
  const [err, setErr] = useState<unknown>(null);
  const [dup, setDup] = useState(false);
  const [busy, setBusy] = useState(false);
  const set = (key: string, p: Partial<Row>) => setRows(rows.map((x) => (x.key === key ? { ...x, ...p } : x)));
  const sum = rows.reduce((s, x) => s + (toPaise(x.total) ?? 0), 0);
  const tp = toPaise(total);

  const save = async (allowDuplicate = false) => {
    setErr(null);
    setDup(false);
    setBusy(true);
    try {
      if (!supplier.trim()) throw new Error('Wholesaler ka naam daalein.');
      if (!tp) throw new Error('Bill ka total daalein.');
      const paid = pay === 'full' ? tp : pay === 'none' ? 0 : toPaise(part);
      if (paid === null) throw new Error('Kitna diya, sahi daalein.');
      const lines = rows.filter((x) => x.text.trim()).map((x) => {
        const m = x.qty.trim() ? Math.round(Number(x.qty) * 1000) : null;
        if (m !== null && !(m > 0)) throw new Error(`${x.text}: quantity sahi daalein.`);
        if (stock && x.item_id && !m) throw new Error(`${x.text}: kitna aaya, daalein.`);
        const t = x.total.trim() ? toPaise(x.total) : null;
        if (x.total.trim() && t === null) throw new Error(`${x.text}: rakam sahi daalein.`);
        const unit = items.find((i) => i.id === x.item_id)?.unit;
        return { text: x.text, qty_text: x.qty_text || (m ? `${m / 1000} ${unit ?? ''}`.trim() : null), total_paise: t, item_id: x.item_id || null, qty_milli: m };
      });
      await api('POST', `/supplier-bills/${bill.id}/save`, {
        // the draft is locked on the server and can be saved only once, so a retry can never add stock twice
        client_id: newId(),
        supplier_name: supplier, bill_no: billNo || null, bill_date: date, total_paise: tp, paid_paise: paid,
        add_stock: stock && lines.some((l) => l.item_id), lines, ...(allowDuplicate ? { allow_duplicate: true } : {}),
      });
      onSaved();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'DUPLICATE_BILL') setDup(true);
      else if (e instanceof ApiError && e.code === 'ALREADY_SAVED') onSaved();
      else setErr(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {r && <p className="small warn">AI galat padh sakta hai. Photo se milaiye.</p>}
      <Field label="Wholesaler ka naam"><input value={supplier} maxLength={60} onChange={(e) => setSupplier(e.target.value)} /></Field>
      <div className="row two">
        <Field label="Bill no."><input value={billNo} maxLength={30} onChange={(e) => setBillNo(e.target.value)} /></Field>
        <Field label="Tareekh"><input type="date" value={date} max={today()} onChange={(e) => setDate(e.target.value)} /></Field>
      </div>
      <Field label="Bill ka total ₹"><input inputMode="decimal" value={total} onChange={(e) => setTotal(e.target.value)} /></Field>
      {rows.map((x) => {
        const item = items.find((i) => i.id === x.item_id);
        return (
          <div key={x.key} className={`review-row ${stock && x.item_id && !x.qty ? 'needs' : ''}`}>
            <div className="review-fields">
              <input className="grow" value={x.text} maxLength={80} aria-label="Bill par naam" placeholder="Bill par naam" onChange={(e) => set(x.key, { text: e.target.value })} />
              <button type="button" className="btn ghost" aria-label={`${x.text} hatao`} onClick={() => setRows(rows.filter((y) => y.key !== x.key))}>✕</button>
            </div>
            {x.qty_text && <div className="small muted">Bill par: {x.qty_text}</div>}
            <select value={x.item_id} aria-label={`${x.text}: aapka item`} onChange={(e) => set(x.key, { item_id: e.target.value, qty: '' })}>
              <option value="">Stock mein mat jodo</option>
              {items.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
            </select>
            <div className="review-fields">
              <input inputMode="decimal" value={x.qty} aria-label={`${x.text}: kitna`} placeholder="Kitna" onChange={(e) => set(x.key, { qty: e.target.value })} />
              <span className="small">{item?.unit ?? ''}</span>
              <input className="grow" inputMode="decimal" value={x.total} aria-label={`${x.text}: rakam`} placeholder="Rakam ₹" onChange={(e) => set(x.key, { total: e.target.value })} />
            </div>
          </div>
        );
      })}
      <Button kind="ghost" onClick={() => setRows([...rows, { key: newId(), text: '', qty_text: '', item_id: '', qty: '', total: '' }])}>+ Line jodo</Button>
      {tp !== null && sum > 0 && sum !== tp && <p className="small warn">Lines ka jod {rs(sum)} hai, bill ka total {rs(tp)}. Tax ya discount ho to theek hai, warna check karein.</p>}
      <div className="seg">
        {([['full', 'Poora diya'], ['part', 'Thoda diya'], ['none', 'Udhaar']] as const).map(([k, l]) => <button key={k} className={pay === k ? 'on' : ''} onClick={() => setPay(k)}>{l}</button>)}
      </div>
      {pay === 'part' && <Field label="Kitna diya ₹"><input inputMode="decimal" value={part} onChange={(e) => setPart(e.target.value)} /></Field>}
      <label className="check"><input type="checkbox" checked={stock} onChange={(e) => setStock(e.target.checked)} /> <span>Chune hue items stock mein bhi jodo. Maal pehle hi jod diya ho to hata dein.</span></label>
      <ErrorText error={err} />
      {dup && (
        <div className="warn">
          <p>Is wholesaler ka yeh bill number pehle se save hai.</p>
          <Button kind="danger" disabled={busy} onClick={() => void save(true)}>Phir bhi save karo</Button>
        </div>
      )}
      <div className="row">
        <Button big disabled={busy} onClick={() => void save()}>Save</Button>
        <Button kind="danger" disabled={busy} onClick={async () => { if (!window.confirm('Yeh photo hata dein?')) return; try { await api('DELETE', `/supplier-bills/${bill.id}`); onDiscarded(); } catch (e) { setErr(e); } }}>Hatao</Button>
      </div>
    </>
  );
}
