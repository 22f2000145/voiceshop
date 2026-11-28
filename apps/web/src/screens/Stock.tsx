import { useState } from 'react';
import { api } from '../api';
import type { Me } from '../App';
import SupplierBills from './SupplierBills';
import { Button, ErrorText, Field, Modal, qtyText, useAction, useAsync } from '../ui';

const GROUPS: Array<[string, string]> = [
  ['out_of_stock', 'Khatam'],
  ['finishing_soon', 'Jaldi khatam (7 din)'],
  ['below_low_level', 'Kam stock'],
  ['needs_count', 'Ginti karni hai'],
  ['not_sold_14d', '14 din se nahi bika'],
];

export default function Stock({ me }: { me: Me }) {
  const data = useAsync(() => api('GET', '/stock/update'), []);
  const [adj, setAdj] = useState<any>(null);
  const [bills, setBills] = useState(false);
  const canBills = me.current_shop!.permissions.includes('stock.in') && me.current_shop!.permissions.includes('cost.view');
  if (bills)
    return (
      <div className="screen">
        <Button kind="ghost" onClick={() => { setBills(false); data.reload(); }}>‹ Stock</Button>
        <SupplierBills />
      </div>
    );
  const canAdjust = me.current_shop!.permissions.includes('stock.adjust') || me.current_shop!.pin_permissions.includes('stock.adjust');
  return (
    <div className="screen">
      <h2>Stock update</h2>
      {canBills && <Button kind="ghost" onClick={() => setBills(true)}>🧾 Wholesaler ke bill / maal jodo</Button>}
      <ErrorText error={data.error} />
      {GROUPS.map(([k, label]) => {
        const rows = data.data?.[k] ?? [];
        if (!rows.length) return null;
        return (
          <section key={k}>
            <h3>{label} ({rows.length})</h3>
            {rows.map((r: any) => (
              <button key={r.id} className="list-row" onClick={() => canAdjust && setAdj(r)}>
                <span>{r.name}</span>
                <span className="muted">{qtyText(r.stock_milli, r.unit)}{r.days_left !== null && k === 'finishing_soon' ? ` · ${r.days_left} din` : ''}</span>
              </button>
            ))}
          </section>
        );
      })}
      {adj && <Adjust item={adj} onClose={() => setAdj(null)} onDone={() => (setAdj(null), data.reload())} />}
    </div>
  );
}

function Adjust({ item, onClose, onDone }: { item: any; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState<'count_adjust' | 'damage' | 'expiry' | 'theft' | 'self_use'>('count_adjust');
  const [qty, setQty] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const act = useAction();
  return (
    <Modal title={item.name} onClose={onClose}>
      <div className="seg wrap">
        {(['count_adjust', 'damage', 'expiry', 'theft', 'self_use'] as const).map((r) => (
          <button key={r} className={reason === r ? 'on' : ''} onClick={() => setReason(r)}>{{ count_adjust: 'Ginti', damage: 'Toota', expiry: 'Expire', theft: 'Chori', self_use: 'Ghar' }[r]}</button>
        ))}
      </div>
      <Field label={reason === 'count_adjust' ? `Shelf par kitna hai (${item.unit})` : `Kitna kam (${item.unit})`}>
        <input inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} />
      </Field>
      <ErrorText error={err} />
      <Button big disabled={act.busy} onClick={() => {
        // an empty box is "not typed yet", never 0 (a count of 0 must be typed as 0)
        const m = qty.trim() ? Math.round(Number(qty) * 1000) : NaN;
        if (!Number.isFinite(m) || m < 0 || (reason !== 'count_adjust' && m === 0)) return setErr(new Error('Quantity sahi daalein.'));
        void act.run(async (client_id) => {
          await api('POST', '/stock/adjust', { client_id, item_id: item.id, reason, ...(reason === 'count_adjust' ? { counted_milli: m } : { qty_milli: m }) });
          onDone();
        }, setErr);
      }}>Save</Button>
    </Modal>
  );
}
