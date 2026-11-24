import { useState } from 'react';
import { api } from '../api';
import { Chat, type ChatMessage } from '../Chat';
import type { Me } from '../App';
import { Button, ErrorText, qtyText, rs, useAsync, WhatsAppButton } from '../ui';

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
      {full && <AskAi />}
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
            {d.purchases_paise !== undefined && <Stat label="Maal kharida (bill)" value={rs(d.purchases_paise)} />}
            {d.supplier_due_paise > 0 && <Stat label="Wholesaler ko dena" value={rs(d.supplier_due_paise)} />}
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

/** A typed question → the AI picks a report → the numbers come from our own report, never from the AI. */
function AskAi() {
  const status = useAsync(() => api<{ enabled: boolean }>('GET', '/ai/status'), []);
  const [q, setQ] = useState('');
  const [chat, setChat] = useState<ChatMessage[]>([]);
  const [busy, setBusy] = useState(false);
  if (!status.data?.enabled) return null;
  const add = (who: ChatMessage['who'], text: string) => setChat((c) => [...c.slice(-40), { who, text }]);
  const ask = async (question: string) => {
    if (busy || !question.trim()) return;
    add('you', question.trim());
    setQ('');
    setBusy(true);
    try {
      const c = await api<{ topic: string; period: string }>('POST', '/ai/ask', { question });
      add('app', c.topic === 'unknown'
        ? 'Iska jawab report mein nahi hai. Bikri, munafa, item, kharcha ya udhaar ke baare mein poochiye.'
        : answer(c.topic, c.period, await api('GET', `/reports/summary?period=${c.period}`)));
    } catch (e) {
      add('app', e instanceof Error ? e.message : 'Jawab nahi mila. Phir se poochiye.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="ask" aria-label="Report se sawaal">
      <Chat messages={chat} thinking={busy} />
      {!chat.length && (
        <div className="chips">
          {['Is hafte kya zyada bika?', 'Aaj kitna munafa hua?', 'Kitna udhaar baaki hai?'].map((x) => <button key={x} type="button" onClick={() => void ask(x)}>{x}</button>)}
        </div>
      )}
      <form className="typed" onSubmit={(e) => { e.preventDefault(); void ask(q); }}>
        <input value={q} maxLength={200} onChange={(e) => setQ(e.target.value)} placeholder="Dukaan ke baare mein poochiye…" aria-label="Sawaal likhiye" />
        <Button type="submit" disabled={busy || !q.trim()}>Poocho</Button>
      </form>
    </section>
  );
}

const PERIOD_NAMES: Record<string, string> = { today: 'Aaj', yesterday: 'Kal', '7d': 'Pichhle 7 din', '30d': 'Pichhle 30 din', this_week: 'Is hafte', last_week: 'Pichhle hafte', this_month: 'Is mahine', last_month: 'Pichhle mahine', fy: 'Is saal' };

function answer(topic: string, period: string, d: any): string {
  const p = PERIOD_NAMES[period] ?? period;
  switch (topic) {
    case 'sales': return `${p}: bikri ${rs(d.net_sales_paise)}, ${d.bills} bill.`;
    case 'profit': return d.profit ? `${p}: andaazan munafa ${rs(d.profit.estimated_profit_paise)}.` : 'Munafa dekhne ki ijaazat nahi hai.';
    case 'top_items': return `${p} sabse zyada: ${d.top_by_value.slice(0, 5).map((i: any) => `${i.name} (${rs(i.sales_paise)})`).join(', ') || 'kuch nahi'}.`;
    case 'payments': return `${p}: ${d.payment_split.map((x: any) => `${x.mode}${x.status === 'pending' ? ' (pending)' : ''} ${rs(x.amount_paise)}`).join(', ') || 'koi payment nahi'}.`;
    case 'expenses': return `${p}: kharcha ${rs(d.expenses_paise)}.`;
    case 'udhaar': return `Abhi kul udhaar ${rs(d.udhaar_outstanding_paise)}.`;
    case 'low_stock': return `Abhi ${d.low_stock_items} item kam ya khatam hain. Stock screen dekhiye.`;
    case 'busy_hours': {
      const h = d.by_hour.reduce((a: any, b: any) => (b.bills > a.bills ? b : a));
      return h.bills ? `${p}: sabse zyada bheed ${h.hour}:00 baje (${h.bills} bill).` : `${p}: koi bill nahi.`;
    }
    case 'purchases': return d.purchases_paise === undefined ? 'Kharid dekhne ki ijaazat nahi hai.' : `${p}: ${rs(d.purchases_paise)} ka maal kharida. Wholesalers ko abhi ${rs(d.supplier_due_paise)} dena hai.`;
    case 'returns': return `${p}: wapsi ${rs(d.returns_paise)}.`;
    default: return 'Jawab nahi mila.';
  }
}
