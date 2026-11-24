// Check sheet for a list the AI helped to read, and the "how much?" card for one item.
import { useState } from 'react';
import { normalise, parseItemPhrases, resolveQty, unitLooksMissing, type ItemPhrase } from '@voiceshop/core';
import { Button, ErrorText, Field, Modal } from '../../ui';
import type { Item } from '../../types';

/** qty is in the item's own unit (pcs / kg / l) */
export interface ReviewRow { said: string; item_id: string; qty: string; /** what was said, used when an item is chosen by hand */ spoken?: ItemPhrase['qty']; /** the AI chose an item that does not sound like what was said */ guess?: boolean }

export function reviewPhrase(r: ReviewRow, item: Item): ItemPhrase {
  return { query: item.name, qty: { milli: Math.round(Number(r.qty) * 1000), unit: item.unit } };
}

export function ReviewSheet({ rows: start, items, onClose, onAccept }: {
  rows: ReviewRow[]; items: Item[]; onClose: () => void;
  onAccept: (rows: ReviewRow[], learn: Array<{ id: string; said: string }>) => void;
}) {
  const [rows, setRows] = useState(start.map((r, i) => ({ ...r, key: i, first: r.item_id })));
  const [err, setErr] = useState<unknown>(null);
  const set = (key: number, p: Partial<ReviewRow>) => setRows(rows.map((r) => (r.key === key ? { ...r, ...p } : r)));
  const choose = (key: number, id: string) => {
    const r = rows.find((x) => x.key === key)!;
    const it = items.find((x) => x.id === id);
    const q = it && r.spoken && !unitLooksMissing(r.spoken, it) ? resolveQty(r.spoken, it) : undefined;
    set(key, { item_id: id, guess: false, qty: q?.ok ? String(q.qty_milli / 1000) : '' });
  };
  const save = () => {
    setErr(null);
    for (const r of rows) {
      const item = items.find((i) => i.id === r.item_id);
      if (!item) return setErr(new Error(`"${r.said}" ka item chuniye, ya ✕ dabaiye.`));
      const q = r.qty.trim() && Number.isFinite(Number(r.qty)) ? resolveQty(reviewPhrase(r, item).qty, item) : { ok: false as const };
      if (!q.ok) return setErr(new Error(`${item.name}: kitna ${item.unit}? Sahi daalein.`));
    }
    // a name the shopkeeper corrected by hand is learned for next time
    const learn = rows.filter((r) => r.item_id !== r.first).flatMap((r) => {
      const name = parseItemPhrases(normalise(r.said))[0]?.query ?? ''; // without the quantity
      return name && name.length <= 40 ? [{ id: r.item_id, said: name }] : [];
    });
    onAccept(rows, learn);
  };
  return (
    <Modal title={`Yeh ${rows.length} item sahi hain?`} onClose={onClose}>
      {rows.map((r) => {
        const item = items.find((i) => i.id === r.item_id);
        return (
          <div key={r.key} className={`review-row ${item && r.qty && !r.guess ? '' : 'needs'}`}>
            <div className="small muted">Suna: “{r.said}” {r.guess && <span className="tag warn">AI ka andaaza, check karein</span>}</div>
            <div className="review-fields">
              <select value={r.item_id} aria-label={`${r.said}: item`} onChange={(e) => choose(r.key, e.target.value)}>
                <option value="">Item chuniye</option>
                {items.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              </select>
              <input inputMode="decimal" value={r.qty} aria-label={`${r.said}: kitna`} placeholder="Kitna" onChange={(e) => set(r.key, { qty: e.target.value })} />
              <span className="small">{item?.unit ?? ''}</span>
              <button type="button" className="btn ghost" aria-label={`${r.said} hatao`} onClick={() => setRows(rows.filter((x) => x.key !== r.key))}>✕</button>
            </div>
          </div>
        );
      })}
      <ErrorText error={err} />
      <div className="row">
        <Button big disabled={!rows.length} onClick={save}>Bill mein jodo</Button>
        <Button big kind="ghost" onClick={onClose}>Cancel</Button>
      </div>
    </Modal>
  );
}

export function QtyCard({ item, message, onClose, onSave }: { item: Item; message: string; onClose: () => void; onSave: (qty: string) => void }) {
  const [qty, setQty] = useState('');
  return (
    <Modal title={`${item.name}: kitna?`} onClose={onClose}>
      <p className="small warn">{message}</p>
      <Field label={`Kitna (${item.unit})`}><input inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} /></Field>
      <div className="row">
        <Button big disabled={!(Number(qty) > 0)} onClick={() => onSave(qty)}>Jodo</Button>
        <Button big kind="ghost" onClick={onClose}>Chhod do</Button>
      </div>
    </Modal>
  );
}
