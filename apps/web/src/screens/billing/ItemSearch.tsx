// Tap-to-add search, and the quick "new item" form used when a spoken item is not in the catalogue.
import { useState } from 'react';
import { matchItem } from '@voiceshop/core';
import { api } from '../../api';
import { Button, ErrorText, Field, Modal, toPaise, useAction } from '../../ui';
import type { Item } from '../../types';

export function ItemSearch({ items, onAdd }: { items: Item[]; onAdd: (i: Item) => void }) {
  const [q, setQ] = useState('');
  const hits = q.trim() ? matchItem(q, items.map((i) => ({ id: i.id, name: i.name, aliases: i.aliases.map((a) => a.alias) }))).candidates : [];
  return (
    <div className="search">
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Saman dhoondo" aria-label="Search items" maxLength={60} />
      {hits.length > 0 && (
        <div className="hits">
          {hits.map((h) => (
            <button key={h.id} onClick={() => { onAdd(items.find((i) => i.id === h.id)!); setQ(''); }}>{h.name}</button>
          ))}
        </div>
      )}
    </div>
  );
}

export function QuickAdd({ name, onClose, onCreated }: { name: string; onClose: () => void; onCreated: (i: Item) => void }) {
  const [n, setN] = useState(name.replace(/\b\w/g, (m) => m.toUpperCase()));
  const [price, setPrice] = useState('');
  const [unit, setUnit] = useState<'pcs' | 'kg' | 'l'>('pcs');
  const [err, setErr] = useState<unknown>(null);
  const act = useAction();
  return (
    <Modal title="Naya item" onClose={onClose}>
      <Field label="Naam"><input value={n} maxLength={60} onChange={(e) => setN(e.target.value)} /></Field>
      <Field label="Daam (₹ per piece / kg / litre)"><input inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} /></Field>
      <div className="seg">
        {(['pcs', 'kg', 'l'] as const).map((u) => <button key={u} className={unit === u ? 'on' : ''} onClick={() => setUnit(u)}>{u}</button>)}
      </div>
      <ErrorText error={err} />
      <Button big disabled={act.busy || toPaise(price) === null || !n.trim()} onClick={() => void act.run(async () => {
        const r = await api('POST', '/items', { name: n, unit, price_paise: toPaise(price), aliases: [name].filter((a) => a.length <= 40), needs_details: true });
        onCreated(r.item);
      }, setErr)}>Banao</Button>
    </Modal>
  );
}
