import { useState } from 'react';
import { api } from '../api';
import type { Me } from '../App';
import { ErrorText, qtyText, rs, useAsync, WhatsAppButton } from '../ui';

const PERIODS: Array<[string, string]> = [['today', 'Aaj'], ['yesterday', 'Kal'], ['7d', '7 din'], ['this_month', 'Is mahine'], ['last_month', 'Pichhla mahina'], ['fy', 'Saal']];

export default function Reports({ me }: { me: Me }) {
  const full = me.current_shop!.permissions.includes('report.full');
  const [period, setPeriod] = useState('today');
  const r = useAsync(() => api('GET', `/reports/summary?period=${full ? period : 'today'}`), [period]);
  const d = r.data;
  return (
    <div className="screen">
      {full && (
        <div className="seg wrap">
          {PERIODS.map(([k, l]) => <button key={k} className={period === k ? 'on' : ''} onClick={() => setPeriod(k)}>{l}</button>)}
        </div>
      )}
      <ErrorText error={r.error} />
      {full && (period === 'today' || period === 'yesterday') && (
        <WhatsAppButton path={`/whatsapp/daily-summary?period=${period}`} refresh={d} label={`${period === 'today' ? 'Aaj' : 'Kal'} ka hisaab mujhe WhatsApp karo`} />
      )}
      {d && !full && <p className="big-text">Aaj {d.bills} bill</p>}
      {d && full && (
        <>
          <div className="stats">
            <Stat label="Bikri" value={rs(d.net_sales_paise)} />
            <Stat label="Bill" value={String(d.bills)} />
            <Stat label="Average bill" value={rs(d.average_bill_paise)} />
            {d.profit && <Stat label="Andaazan munafa" value={rs(d.profit.estimated_profit_paise)} />}
            <Stat label="Kharcha" value={rs(d.expenses_paise)} />
            <Stat label="Kul udhaar" value={rs(d.udhaar_outstanding_paise)} />
          </div>
          <h3>Payment</h3>
          {d.payment_split.map((p: any) => <div className="line" key={p.mode + p.status}><span>{p.mode}{p.status === 'pending' ? ' (pending)' : ''}</span><span>{rs(p.amount_paise)}</span></div>)}
          {(d.voids.count > 0 || d.returns_paise > 0 || d.discounts_paise > 0) && (
            <>
              <h3>Dhyan dein</h3>
              <div className="line"><span>Void bills</span><span>{d.voids.count} · {rs(d.voids.amount_paise)}</span></div>
              <div className="line"><span>Wapsi</span><span>{rs(d.returns_paise)}</span></div>
              <div className="line"><span>Discount</span><span>{rs(d.discounts_paise)}</span></div>
            </>
          )}
          <h3>Sabse zyada bika</h3>
          {d.top_by_value.map((i: any) => <div className="line" key={i.item_id}><span>{i.name} · {qtyText(i.qty_milli, i.unit)}</span><span>{rs(i.sales_paise)}</span></div>)}
          {d.profit?.profit_unknown_items.length > 0 && <p className="muted small">Kharid daam nahi: {d.profit.profit_unknown_items.map((i: any) => i.name).join(', ')}</p>}
          {d.by_day.length > 1 && (
            <>
              <h3>Din ke hisaab se</h3>
              <Bars rows={d.by_day.map((x: any) => ({ label: x.day.slice(5), value: x.sales_paise }))} best={d.best_day?.day.slice(5)} />
            </>
          )}
          <h3>Ghante ke hisaab se</h3>
          <Bars rows={d.by_hour.filter((h: any) => h.hour >= 6 && h.hour <= 23).map((h: any) => ({ label: String(h.hour), value: h.sales_paise }))} />
          {d.staff.length > 1 && (
            <>
              <h3>Staff</h3>
              {d.staff.map((s: any) => <div className="line" key={s.user_id}><span>{s.name}</span><span>{s.bills} bill · {s.voids} void · {s.returns} wapsi</span></div>)}
            </>
          )}
          {d.top_debtors.length > 0 && (
            <>
              <h3>Sabse zyada udhaar</h3>
              {d.top_debtors.map((c: any) => <div className="line" key={c.id}><span>{c.name}</span><span>{rs(c.balance_paise)}</span></div>)}
            </>
          )}
        </>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return <div className="stat"><div className="muted small">{label}</div><div className="stat-v">{value}</div></div>;
}

function Bars({ rows, best }: { rows: Array<{ label: string; value: number }>; best?: string }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <div className="bars" role="img" aria-label="Sales chart">
      {rows.map((r) => (
        <div key={r.label} className="bar-col" title={`${r.label}: ${rs(r.value)}`}>
          <div className={`bar ${best === r.label ? 'best' : ''}`} style={{ height: `${Math.round((r.value / max) * 100)}%` }} />
          <span>{r.label}</span>
        </div>
      ))}
    </div>
  );
}
