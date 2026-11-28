import { useState } from 'react';
import { api } from '../api';
import type { Me } from '../App';
import { Button, ErrorText, Field, Modal, qtyText, rs, toPaise, useAction, useAsync } from '../ui';
import type { Item } from '../types';
import StarterCatalogue from './StarterCatalogue';

export default function Items({ me }: { me: Me }) {
  const perms = me.current_shop!.permissions;
  const [q, setQ] = useState('');
  const list = useAsync(() => api<{ items: Item[] }>('GET', `/items${q ? `?q=${encodeURIComponent(q)}` : ''}`), [q]);
  const [edit, setEdit] = useState<Item | 'new' | null>(null);
  const [starter, setStarter] = useState(false);
  const canStarter = perms.includes('item.create') && perms.includes('item.price');
  return (
    <div className="screen">
      <div className="row">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Dhoondo" aria-label="Search items" maxLength={60} />
        {perms.includes('item.create') && <Button onClick={() => setEdit('new')}>+ Naya</Button>}
      </div>
      {canStarter && <Button kind="ghost" onClick={() => setStarter(true)}>Ready list se items jodo</Button>}
      <ErrorText error={list.error} />
      {list.data?.items.length === 0 && !q && canStarter && <p className="muted">Abhi koi item nahi hai. Ready list se chuniye, ya "+ Naya" se khud likhiye.</p>}
      {list.data?.items.map((i) => (
        <button key={i.id} className="list-row" onClick={() => setEdit(i)}>
          <div>
            <strong>{i.name}</strong> {i.needs_details && <span className="tag">details</span>} {i.needs_count && <span className="tag warn">count</span>}
            <div className="muted small">{i.aliases.slice(0, 4).map((a) => a.alias).join(', ')}</div>
          </div>
          <div className="right">
            <div>{rs(i.price_paise)}/{i.unit}</div>
            <div className={`small ${i.stock_milli <= i.low_level_milli ? 'warn' : 'muted'}`}>{qtyText(i.stock_milli, i.unit)}</div>
          </div>
        </button>
      ))}
      {starter && <StarterCatalogue onClose={() => (setStarter(false), list.reload())} />}
      {edit && <ItemForm me={me} item={edit === 'new' ? null : edit} onClose={() => setEdit(null)} onSaved={() => (setEdit(null), list.reload())} />}
    </div>
  );
}

function ItemForm({ me, item, onClose, onSaved }: { me: Me; item: Item | null; onClose: () => void; onSaved: () => void }) {
  const perms = me.current_shop!.permissions;
  const [name, setName] = useState(item?.name ?? '');
  const [unit, setUnit] = useState<Item['unit']>(item?.unit ?? 'pcs');
  const [price, setPrice] = useState(item ? String(item.price_paise / 100) : '');
  const [cost, setCost] = useState(item?.cost_paise != null ? String(item.cost_paise / 100) : '');
  const [aliases, setAliases] = useState('');
  const [stock, setStock] = useState('');
  const [low, setLow] = useState(item ? String(item.low_level_milli / 1000) : '');
  const [packs, setPacks] = useState<PackRow[]>(() => (item?.units ?? []).map((u) => ({ name: u.name as PackName, qty: String(u.factor_milli / 1000) })));
  const [err, setErr] = useState<unknown>(null);
  const canPrice = !item || perms.includes('item.price');
  const canCost = perms.includes('cost.view');
  const act = useAction();
  const save = () => act.run(async () => {
      const p = toPaise(price);
      if (p === null) throw new Error('Daam sahi daalein.');
      const c = cost ? toPaise(cost) : null;
      const lowMilli = low ? Math.round(Number(low) * 1000) : 0;
      if (!Number.isFinite(lowMilli) || lowMilli < 0) throw new Error('Low level sahi daalein.');
      const units = packsToUnits(packs, unit);
      if (!item) {
        const st = stock ? Math.round(Number(stock) * 1000) : 0;
        await api('POST', '/items', {
          name, unit, price_paise: p, low_level_milli: lowMilli,
          ...(canCost && c !== null ? { cost_paise: c } : {}),
          ...(st > 0 ? { opening_stock_milli: st } : {}),
          ...(units.length ? { units } : {}),
          aliases: aliases.split(',').map((a) => a.trim()).filter(Boolean).slice(0, 20),
        });
      } else {
        await api('PATCH', `/items/${item.id}`, {
          name, low_level_milli: lowMilli, expected_version: item.version,
          ...(canPrice && p !== item.price_paise ? { price_paise: p } : {}),
          ...(canCost && cost !== '' && c !== item.cost_paise ? { cost_paise: c } : {}),
          needs_details: false,
          ...(sameUnits(units, item.units) ? {} : { units }),
        });
        for (const a of aliases.split(',').map((x) => x.trim()).filter(Boolean)) await api('POST', `/items/${item.id}/aliases`, { alias: a });
      }
      onSaved();
  }, setErr);
  return (
    <Modal title={item ? item.name : 'Naya item'} onClose={onClose}>
      <Field label="Naam"><input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} /></Field>
      {!item && (
        <div className="seg">
          {(['pcs', 'kg', 'l'] as const).map((u) => <button key={u} className={unit === u ? 'on' : ''} onClick={() => setUnit(u)}>{u}</button>)}
        </div>
      )}
      <Field label={`Bikri daam ₹ / ${unit}`}><input inputMode="decimal" value={price} disabled={!canPrice} onChange={(e) => setPrice(e.target.value)} /></Field>
      {canCost && <Field label={`Kharid daam ₹ / ${unit}`}><input inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} /></Field>}
      {!item && <Field label={`Abhi stock (${unit})`}><input inputMode="decimal" value={stock} onChange={(e) => setStock(e.target.value)} /></Field>}
      <Field label={`Kam stock alert (${unit})`}><input inputMode="decimal" value={low} onChange={(e) => setLow(e.target.value)} /></Field>
      {(!item || perms.includes('item.edit')) && <PackSizes unit={unit} rows={packs} onChange={setPacks} />}
      <Field label="Aur naam (comma se), jaise: namak, salt"><input value={aliases} maxLength={300} onChange={(e) => setAliases(e.target.value)} /></Field>
      {item && <p className="muted small">Naam: {item.aliases.map((a) => a.alias).join(', ')}</p>}
      <ErrorText error={err} />
      <div className="row">
        <Button big disabled={act.busy} onClick={() => void save()}>Save</Button>
        {item && perms.includes('item.archive') && (
          <Button kind="danger" onClick={async () => { try { await api('POST', `/items/${item.id}/archive`); onSaved(); } catch (e) { setErr(e); } }}>Archive</Button>
        )}
      </div>
      {item && perms.includes('stock.in') && <StockInline item={item} onDone={onSaved} />}
    </Modal>
  );
}

const PACK_NAMES = ['peti', 'box', 'bora', 'dozen', 'packet', 'carton', 'dabba', 'kg', 'l'] as const;
type PackName = (typeof PACK_NAMES)[number];
type PackRow = { name: PackName; qty: string };

/** Pack rows → API units; throws a shopkeeper-readable error on bad input. */
export function packsToUnits(rows: PackRow[], unit: Item['unit']) {
  const seen = new Set<string>();
  return rows.map((r) => {
    const n = Number(r.qty);
    const milli = Math.round(n * 1000);
    if (!r.qty.trim() || !Number.isFinite(n) || milli <= 0) throw new Error(`${r.name}: kitne ${unit} hain, sahi daalein.`);
    if (unit === 'pcs' && milli % 1000 !== 0) throw new Error(`${r.name}: pura number daalein (jaise 24).`);
    if (seen.has(r.name)) throw new Error(`${r.name} do baar likha hai.`);
    seen.add(r.name);
    return { name: r.name, factor_milli: milli };
  });
}

function sameUnits(a: Array<{ name: string; factor_milli: number }>, b: Array<{ name: string; factor_milli: number }>) {
  const k = (x: typeof a) => x.map((u) => `${u.name}:${u.factor_milli}`).sort().join(',');
  return k(a) === k(b);
}

function PackSizes({ unit, rows, onChange }: { unit: Item['unit']; rows: PackRow[]; onChange: (r: PackRow[]) => void }) {
  const set = (i: number, r: Partial<PackRow>) => onChange(rows.map((x, j) => (j === i ? { ...x, ...r } : x)));
  // kg and litre convert only between each other (oil, milk); they make no sense on pieces or on the item's own unit
  const names = PACK_NAMES.filter((n) => (n !== 'kg' && n !== 'l') || (unit !== 'pcs' && n !== unit));
  const next = names.find((n) => !rows.some((r) => r.name === n));
  return (
    <div className="subcard">
      <p className="small"><strong>Peti / box</strong>: ek peti mein kitne {unit}? Phir bill mein "2 peti" bol sakte hain.</p>
      {rows.map((r, i) => (
        <div key={i} className="pack-row">
          <span>1</span>
          <select value={r.name} aria-label="Pack name" onChange={(e) => set(i, { name: e.target.value as PackName, ...(e.target.value === 'dozen' && !r.qty ? { qty: '12' } : {}) })}>
            {names.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
          <span>=</span>
          <input inputMode="decimal" value={r.qty} placeholder="24" aria-label={`${r.name} mein kitne ${unit}`} onChange={(e) => set(i, { qty: e.target.value })} />
          <span>{unit}</span>
          <button type="button" className="btn ghost" aria-label={`${r.name} hatao`} onClick={() => onChange(rows.filter((_, j) => j !== i))}>✕</button>
        </div>
      ))}
      {next && rows.length < 10 && (
        <Button kind="ghost" onClick={() => onChange([...rows, { name: next, qty: next === 'dozen' ? '12' : '' }])}>+ Peti / box</Button>
      )}
    </div>
  );
}

function StockInline({ item, onDone }: { item: Item; onDone: () => void }) {
  const [qty, setQty] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const act = useAction();
  return (
    <div className="row">
      <input inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} placeholder={`Maal aaya (${item.unit})`} aria-label="Stock received" />
      <Button kind="ghost" disabled={act.busy} onClick={() => {
        const m = Math.round(Number(qty) * 1000);
        if (!Number.isFinite(m) || m <= 0) return setErr(new Error('Quantity sahi daalein.'));
        void act.run(async (client_id) => { await api('POST', '/stock/in', { client_id, lines: [{ item_id: item.id, qty_milli: m }] }); onDone(); }, setErr);
      }}>+ Stock</Button>
      <ErrorText error={err} />
    </div>
  );
}
