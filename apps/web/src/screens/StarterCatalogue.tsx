// Ready-made item list for a new shop: pick the shop type, tick items, check prices, import.
import { useState } from 'react';
import { SHOP_TYPES, SHOP_TYPE_LABELS, type ShopType, type StarterItem } from '@voiceshop/core';
import { api } from '../api';
import { Button, ErrorText, Modal, toPaise, useAsync } from '../ui';

type Row = StarterItem & { already_added: boolean; similar_to: string | null };

export default function StarterCatalogue({ onClose }: { onClose: () => void }) {
  const [type, setType] = useState<ShopType>('kirana');
  const list = useAsync(() => api<{ items: Row[] }>('GET', `/catalogue/starter?shop_type=${type}`), [type]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [err, setErr] = useState<unknown>(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  // guard against showing the previous type's rows while the next list loads
  const rows = (list.data?.items ?? []).filter((i) => i.shop_type === type);
  const free = rows.filter((i) => !i.already_added);
  const fresh = free.filter((i) => !i.similar_to); // "select all" leaves out what the shop has under another spelling
  const chosen = free.filter((i) => picked.has(i.key));
  const categories = [...new Set(rows.map((i) => i.category))];
  const priceOf = (i: Row) => prices[i.key] ?? String(i.price_paise / 100);

  const toggle = (keys: string[], on: boolean) =>
    setPicked((old) => {
      const next = new Set(old);
      for (const k of keys) on ? next.add(k) : next.delete(k);
      return next;
    });

  const save = async (what: Row[]) => {
    setErr(null);
    setMsg('');
    setBusy(true);
    try {
      const items = what.map((i) => {
        const p = toPaise(priceOf(i));
        if (!p) throw new Error(`${i.name}: daam sahi daalein.`);
        return { key: i.key, price_paise: p };
      });
      const r = await api<{ added: number; skipped: string[] }>('POST', '/catalogue/starter/import', { items });
      setMsg(`${r.added} item jud gaye.${r.skipped.length ? ` Pehle se the: ${r.skipped.join(', ')}.` : ''} Stock baad mein daal sakte hain.`);
      setPicked(new Set());
      list.reload();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Ready list" onClose={onClose}>
      <div className="seg">
        {SHOP_TYPES.map((t) => <button key={t} className={type === t ? 'on' : ''} disabled={busy} onClick={() => { setType(t); setPicked(new Set()); setMsg(''); setErr(null); }}>{SHOP_TYPE_LABELS[t]}</button>)}
      </div>
      <p className="small warn">Daam sirf andaaze hain. Jodne se pehle apne daam check karein.</p>
      {fresh.length > 0 && !picked.size && (
        <Button big disabled={busy} onClick={() => void save(fresh)}>{busy ? 'Jod raha hoon…' : `Poori ${SHOP_TYPE_LABELS[type]} list jodo (${fresh.length} item)`}</Button>
      )}
      {msg && <p className="ok" role="status">{msg}</p>}
      {!picked.size && <ErrorText error={err} />}
      <ErrorText error={list.error} />
      {categories.map((cat) => {
        const keys = fresh.filter((i) => i.category === cat).map((i) => i.key);
        const all = keys.length > 0 && keys.every((k) => picked.has(k));
        return (
          <div key={cat} className="subcard">
            <label className="check">
              <input type="checkbox" checked={all} disabled={!keys.length || busy} onChange={() => toggle(keys, !all)} />
              <strong>{cat}</strong>
            </label>
            {rows.filter((i) => i.category === cat).map((i) => (
              <div key={i.key} className="starter-row">
                <label className="check">
                  <input type="checkbox" checked={i.already_added || picked.has(i.key)} disabled={i.already_added || busy} onChange={(e) => toggle([i.key], e.target.checked)} />
                  <span>{i.name} {i.already_added && <span className="tag">hai</span>} {i.similar_to && <span className="tag warn">aapke paas “{i.similar_to}” hai</span>}</span>
                </label>
                {picked.has(i.key) && !i.already_added && (
                  <span className="starter-price">₹ <input inputMode="decimal" value={priceOf(i)} disabled={busy} aria-label={`${i.name} daam`} onChange={(e) => setPrices({ ...prices, [i.key]: e.target.value })} /> /{i.unit}</span>
                )}
              </div>
            ))}
          </div>
        );
      })}
      <div className="starter-save">
        {picked.size > 0 && <ErrorText error={err} />}
        {chosen.length > 0 && <Button big disabled={busy} onClick={() => void save(chosen)}>{chosen.length} item jodo</Button>}
      </div>
    </Modal>
  );
}
