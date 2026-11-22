import { useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  computeBill, costPerBaseUnit, LIST_CANCEL, LIST_DONE, matchCustomer, matchItem, needsSanityConfirm, normalise, parseCommand, resolveQty, schemas, unitLooksMissing,
  type CatalogueEntry, type Command, type ItemPhrase,
} from '@voiceshop/core';
import { api, ApiError, newId } from '../api';
import type { Me } from '../App';
import { listen, speak, speechSupported, type Listener } from '../voice';
import { Button, ErrorText, Field, Modal, qtyText, rs, toPaise, WhatsAppButton } from '../ui';

export interface Item {
  id: string; name: string; unit: 'pcs' | 'kg' | 'l'; price_paise: number; stock_milli: number; allow_loose_pcs: boolean;
  aliases: Array<{ id: string; alias: string }>; units: Array<{ name: string; factor_milli: number }>; cost_paise?: number;
  low_level_milli: number; needs_count: boolean; needs_details: boolean; version: number;
}
export interface Customer { id: string; name: string; nickname: string | null; balance_paise: number; credit_limit_paise: number | null; phone_masked: string | null }
interface Line { item_id: string; name: string; unit: Item['unit']; price_paise: number; list_price_paise: number; qty_milli: number }
interface Draft { lines: Line[]; discount_paise: number; customer_id: string | null; label?: string }

const empty = (): Draft => ({ lines: [], discount_paise: 0, customer_id: null });
const load = <T,>(k: string, d: T): T => {
  try {
    const v = localStorage.getItem(k);
    return v ? (JSON.parse(v) as T) : d;
  } catch {
    return d;
  }
};
const save = (k: string, v: unknown) => {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch {
    /* storage blocked */
  }
};

type Pending =
  | { kind: 'confirm'; text: string; risk: 'medium' | 'high'; run: () => Promise<void> | void }
  | { kind: 'choose'; phrase: ItemPhrase; candidates: Array<{ id: string; name: string }>; rest: Command[] }
  | { kind: 'unknown'; phrase: ItemPhrase };

export default function Billing({ me }: { me: Me }) {
  const shop = me.current_shop!;
  const draftKey = `vs.draft.${shop.id}`;
  const heldKey = `vs.held.${shop.id}`;
  const [items, setItems] = useState<Item[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [shopInfo, setShopInfo] = useState<any>(null);
  const [draft, setDraftState] = useState<Draft>(() => load(draftKey, empty()));
  const [held, setHeld] = useState<Draft[]>(() => load(heldKey, []));
  const undo = useRef<Draft[]>([]);
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState('');
  const [log, setLog] = useState<Array<{ who: 'you' | 'app'; text: string }>>([]);
  const [pending, setPending] = useState<Pending | null>(null);
  const [paying, setPaying] = useState(false);
  const [done, setDone] = useState<any>(null);
  const [typed, setTyped] = useState('');
  const [err, setErr] = useState<unknown>(null);
  const listener = useRef<Listener | null>(null);
  // List mode: voice phrases wait on screen until "done" / "list done" / "likh lo", then run as one sentence,
  // so a pause in the middle of "500 ml ... doodh" doesn't add half an item.
  const [listMode, setListModeState] = useState(() => load<boolean>('vs.listMode', true));
  const setListMode = (on: boolean) => { setListModeState(on); save('vs.listMode', on); };
  const [heard, setHeardState] = useState<string[]>([]);
  const heardRef = useRef<string[]>([]);
  const setHeard = (h: string[]) => { heardRef.current = h; setHeardState(h); };
  const autoTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settings = schemas.ShopSettings.parse(shopInfo?.settings ?? {});

  const refreshData = async () => {
    const [i, c, s] = await Promise.all([api('GET', '/items'), api('GET', '/customers'), api('GET', '/shops/current')]);
    setItems(i.items);
    setCustomers(c.customers);
    setShopInfo(s.shop);
  };
  useEffect(() => {
    refreshData().catch(setErr);
    return () => listener.current?.stop();
  }, []);

  const setDraft = (d: Draft, recordUndo = true) => {
    if (recordUndo) undo.current = [...undo.current.slice(-24), draft];
    setDraftState(d);
    save(draftKey, d);
  };
  const say = (text: string) => {
    setLog((l) => [...l.slice(-30), { who: 'app', text }]);
    if (settings.speak_replies) speak(text, settings.language === 'en' ? 'en-IN' : 'hi-IN');
  };

  const catalogue: CatalogueEntry[] = useMemo(() => items.map((i) => ({ id: i.id, name: i.name, aliases: i.aliases.map((a) => a.alias) })), [items]);
  const comp = useMemo(() => {
    try {
      return computeBill(draft.lines.map((l) => ({ qty_milli: l.qty_milli, unit_price_paise: l.price_paise })), draft.discount_paise, { roundOff: settings.round_off });
    } catch {
      return computeBill(draft.lines.map((l) => ({ qty_milli: l.qty_milli, unit_price_paise: l.price_paise })), 0, { roundOff: settings.round_off });
    }
  }, [draft, settings.round_off]);
  const customer = customers.find((c) => c.id === draft.customer_id) ?? null;

  // ---------- command execution ----------
  const findItem = (q: string) => {
    const m = matchItem(q, catalogue);
    return m.best && !m.ambiguous ? items.find((i) => i.id === m.best!.id) ?? null : null;
  };

  const addPhrase = (d: Draft, p: ItemPhrase, item: Item): Draft | string => {
    const q = resolveQty(p.qty, item);
    if (!q.ok) return `${item.name}: ${q.message}`;
    const lines = [...d.lines];
    const i = lines.findIndex((l) => l.item_id === item.id && l.price_paise === item.price_paise);
    if (i >= 0) lines[i] = { ...lines[i]!, qty_milli: lines[i]!.qty_milli + q.qty_milli };
    else lines.push({ item_id: item.id, name: item.name, unit: item.unit, price_paise: item.price_paise, list_price_paise: item.price_paise, qty_milli: q.qty_milli });
    return { ...d, lines };
  };

  const run = async (cmds: Command[], d0: Draft = draft): Promise<void> => {
    let d = d0;
    for (let ci = 0; ci < cmds.length; ci++) {
      const c = cmds[ci]!;
      const rest = cmds.slice(ci + 1);
      switch (c.intent) {
        case 'ADD_TO_BILL':
        case 'RETURN': {
          if (c.intent === 'RETURN') {
            say('Wapsi ke liye bill kholein: More → Bills.');
            break;
          }
          const added: string[] = [];
          for (let pi = 0; pi < c.items.length; pi++) {
            const p = c.items[pi]!;
            const m = matchItem(p.query, catalogue);
            const item = m.best && !m.ambiguous ? items.find((i) => i.id === m.best!.id) : undefined;
            if (!item) {
              setDraft(d);
              const more = c.items.slice(pi + 1);
              const remaining: Command[] = more.length ? [{ intent: 'ADD_TO_BILL', items: more }, ...rest] : rest;
              if (m.candidates.length) setPending({ kind: 'choose', phrase: p, candidates: m.candidates, rest: remaining });
              else setPending({ kind: 'unknown', phrase: p });
              if (added.length) say(`${added.join(', ')} jod diya.`);
              say(m.candidates.length ? `${p.query} — kaun sa?` : `${p.query} list mein nahi hai.`);
              return;
            }
            const r = addPhrase(d, p, item);
            if (typeof r === 'string') say(r);
            else {
              const newLine = r.lines.find((l) => l.item_id === item.id)!;
              const noUnit = unitLooksMissing(p.qty, item);
              if (noUnit || needsSanityConfirm({ qty_milli: newLine.qty_milli })) {
                setDraft(d);
                const small = item.unit === 'kg' ? 'gram' : 'ml';
                const hint = noUnit ? ` ${(p.qty.milli ?? 0) / 1000} ${small} chahiye to "${(p.qty.milli ?? 0) / 1000} ${small}" bolein.` : '';
                const more = c.items.slice(pi + 1);
                const after: Command[] = more.length ? [{ intent: 'ADD_TO_BILL', items: more }, ...rest] : rest;
                setPending({ kind: 'confirm', risk: 'high', text: `${item.name} ${qtyText(newLine.qty_milli, item.unit)} — itna sahi hai?${hint}`, run: () => run(after, r) });
                return;
              }
              d = r;
              added.push(`${item.name} ${qtyText(r.lines.find((l) => l.item_id === item.id)!.qty_milli, item.unit)}`);
            }
          }
          if (added.length) say(`${added.join(', ')}. Total ${rs(totalOf(d))}`);
          break;
        }
        case 'SET_QTY': {
          const item = findItem(c.item);
          const li = item ? d.lines.findIndex((l) => l.item_id === item.id) : -1;
          if (!item || li < 0) { say(`${c.item} bill mein nahi hai.`); break; }
          const q = resolveQty(c.qty, item);
          if (!q.ok) { say(q.message); break; }
          const setTo = { ...d, lines: d.lines.map((l, i) => (i === li ? { ...l, qty_milli: q.qty_milli } : l)) };
          if (unitLooksMissing(c.qty, item) || needsSanityConfirm({ qty_milli: q.qty_milli })) {
            setDraft(d);
            setPending({ kind: 'confirm', risk: 'high', text: `${item.name} ${qtyText(q.qty_milli, item.unit)} kar dein — itna sahi hai?`, run: () => run(rest, setTo) });
            return;
          }
          d = setTo;
          say(`${item.name} ${qtyText(q.qty_milli, item.unit)} kar diya.`);
          break;
        }
        case 'REMOVE_LINE': {
          const item = findItem(c.item);
          if (!item || !d.lines.some((l) => l.item_id === item.id)) { say(`${c.item} bill mein nahi hai.`); break; }
          d = { ...d, lines: d.lines.filter((l) => l.item_id !== item.id) };
          say(`${item.name} hata diya.`);
          break;
        }
        case 'DISCOUNT': {
          const sub = computeBill(d.lines.map((l) => ({ qty_milli: l.qty_milli, unit_price_paise: l.price_paise }))).subtotal_paise;
          const amt = c.percentBp !== undefined ? Math.floor((sub * c.percentBp) / 10000) : c.amountPaise ?? 0;
          if (amt > sub) { say('Discount bill se zyada hai.'); break; }
          const next = { ...d, discount_paise: amt };
          setDraft(d);
          setPending({ kind: 'confirm', risk: 'medium', text: `${rs(amt)} discount. Naya total ${rs(totalOf(next))}`, run: () => run(rest, next) });
          return;
        }
        case 'CUSTOM_PRICE': {
          const item = findItem(c.item);
          if (!item || !d.lines.some((l) => l.item_id === item.id)) { say(`${c.item} bill mein nahi hai.`); break; }
          d = { ...d, lines: d.lines.map((l) => (l.item_id === item.id ? { ...l, price_paise: c.pricePaise } : l)) };
          say(`${item.name} ${rs(c.pricePaise)} par.`);
          break;
        }
        case 'TOTAL':
          say(`Total ${rs(totalOf(d))}`);
          break;
        case 'COMPLETE_BILL':
          setDraft(d);
          if (!d.lines.length) say('Bill khaali hai.');
          else setPaying(true);
          return;
        case 'PAY_CASH':
        case 'PAY_UPI':
        case 'PAY_CARD':
        case 'PAY_CREDIT': {
          setDraft(d);
          if (!d.lines.length) { say('Bill khaali hai.'); return; }
          if (c.intent === 'PAY_CREDIT' && c.customer) {
            const m = matchCustomer(c.customer, customers);
            if (m.best && !m.ambiguous) d = { ...d, customer_id: m.best.id };
            else say(`${c.customer} — customer chuniye.`);
            setDraft(d);
          }
          setPaying(true);
          window.dispatchEvent(new CustomEvent('vs-pay', { detail: { mode: c.intent.slice(4).toLowerCase(), tendered: c.intent === 'PAY_CASH' ? c.tenderedPaise : undefined } }));
          return;
        }
        case 'HOLD_BILL': {
          if (!d.lines.length) { say('Bill khaali hai.'); break; }
          if (held.length >= 5) { say('5 bill pehle se ruke hain.'); break; }
          const label = c.label ?? customer?.name ?? `Bill ${held.length + 1}`;
          const h = [...held, { ...d, label }];
          setHeld(h);
          save(heldKey, h);
          d = empty();
          say(`${label} wala bill rok diya.`);
          break;
        }
        case 'RESUME_BILL': {
          if (!held.length) { say('Koi ruka bill nahi.'); break; }
          let idx = held.length - 1;
          if (c.label) {
            const m = matchItem(c.label, held.map((h, i) => ({ id: String(i), name: h.label ?? '' })));
            if (m.best) idx = Number(m.best.id);
          }
          if (d.lines.length) {
            const h0 = [...held];
            h0.splice(idx, 1, { ...d, label: customer?.name ?? 'Pichhla' });
            d = held[idx]!;
            setHeld(h0);
            save(heldKey, h0);
          } else {
            d = held[idx]!;
            const h = held.filter((_, i) => i !== idx);
            setHeld(h);
            save(heldKey, h);
          }
          say(`${d.label ?? ''} bill khol diya.`);
          break;
        }
        case 'CLEAR_BILL':
          setDraft(d);
          setPending({ kind: 'confirm', risk: 'medium', text: 'Poora bill hata dein?', run: () => setDraft(empty()) });
          return;
        case 'UNDO': {
          const prev = undo.current.pop();
          if (prev) {
            setDraftState(prev);
            save(draftKey, prev);
            say('Pichhla badlav wapas.');
          } else say('Kuch wapas karne ko nahi.');
          return;
        }
        case 'CONFIRM':
          if (pending?.kind === 'confirm') await confirmPending();
          return;
        case 'DENY':
          cancelPending();
          return;
        case 'STOCK_CHECK': {
          const item = findItem(c.item);
          say(item ? `${item.name}: ${qtyText(item.stock_milli, item.unit)} bacha hai.` : `${c.item} nahi mila.`);
          break;
        }
        case 'STOCK_UPDATE':
        case 'REORDER': {
          const u = await api('GET', '/stock/update');
          say(`${u.out_of_stock.length} khatam, ${u.finishing_soon.length} khatam hone wale, ${u.below_low_level.length} kam.`);
          break;
        }
        case 'CREDIT_BALANCE': {
          const m = matchCustomer(c.customer, customers);
          const cu = m.best && customers.find((x) => x.id === m.best!.id);
          say(cu ? `${cu.name} ka ${rs(cu.balance_paise)} baaki hai.` : `${c.customer} nahi mila.`);
          break;
        }
        case 'CREDIT_PAYMENT': {
          const m = matchCustomer(c.customer, customers);
          const cu = m.best && !m.ambiguous ? customers.find((x) => x.id === m.best!.id) : undefined;
          if (!cu) { say(`${c.customer} nahi mila.`); break; }
          setDraft(d);
          setPending({
            kind: 'confirm', risk: 'high',
            text: `${cu.name} se ${rs(c.amountPaise)} mile? Purana ${rs(cu.balance_paise)}, naya ${rs(cu.balance_paise - c.amountPaise)}.`,
            run: async () => {
              const r = await api('POST', `/customers/${cu.id}/payments`, { client_id: newId(), amount_paise: c.amountPaise, mode: 'cash' });
              say(`Jama ho gaya. ${cu.name} ka baaki ${rs(r.new_balance_paise)}.`);
              await refreshData();
            },
          });
          return;
        }
        case 'EXPENSE':
          setDraft(d);
          setPending({
            kind: 'confirm', risk: 'medium', text: `Kharcha: ${c.category} ${rs(c.amountPaise)}`,
            run: async () => {
              await api('POST', '/expenses', { client_id: newId(), category: c.category, amount_paise: c.amountPaise, note: c.note.slice(0, 120) });
              say('Kharcha likh liya.');
            },
          });
          return;
        case 'STOCK_IN': {
          const lines: Array<{ item_id: string; qty_milli: number; unit_cost_paise?: number }> = [];
          const desc: string[] = [];
          for (const p of c.items) {
            const it = findItem(p.query);
            if (!it) { say(`${p.query} nahi mila.`); return; }
            const q = resolveQty(p.qty, it);
            if (!q.ok) { say(q.message); return; }
            let unit_cost_paise: number | undefined;
            if (c.unitCost) {
              const cost = costPerBaseUnit(c.unitCost.pricePaise, c.unitCost.unit ?? p.qty.unit, it);
              if (cost.ok && cost.cost_paise !== undefined) unit_cost_paise = cost.cost_paise;
            }
            lines.push({ item_id: it.id, qty_milli: q.qty_milli, ...(unit_cost_paise !== undefined ? { unit_cost_paise } : {}) });
            desc.push(`${it.name} +${qtyText(q.qty_milli, it.unit)}${unit_cost_paise ? ` @ ${rs(unit_cost_paise)}` : ''}`);
          }
          setDraft(d);
          setPending({ kind: 'confirm', risk: 'medium', text: `Maal aaya: ${desc.join(', ')}`, run: async () => {
            await api('POST', '/stock/in', { client_id: newId(), lines });
            say('Stock badh gaya.');
            await refreshData();
          } });
          return;
        }
        case 'STOCK_ADJUST': {
          const p = c.items[0]!;
          const it = findItem(p.query);
          if (!it) { say(`${p.query} nahi mila.`); break; }
          const q = resolveQty(p.qty, it);
          if (!q.ok) { say(q.message); break; }
          setDraft(d);
          setPending({ kind: 'confirm', risk: 'high', text: `${it.name} ${qtyText(q.qty_milli, it.unit)} kam karein (${c.reason})?`, run: async () => {
            await api('POST', '/stock/adjust', { client_id: newId(), item_id: it.id, reason: c.reason, qty_milli: q.qty_milli });
            say('Stock theek kar diya.');
            await refreshData();
          } });
          return;
        }
        case 'ADD_ITEM':
          setDraft(d);
          setPending({ kind: 'unknown', phrase: { query: c.name, qty: {} } });
          return;
        case 'PRICE_CHANGE': {
          const it = findItem(c.item);
          if (!it) { say(`${c.item} nahi mila.`); break; }
          setDraft(d);
          setPending({ kind: 'confirm', risk: 'high', text: `${it.name} ka daam ${rs(it.price_paise)} se ${rs(c.pricePaise)}?`, run: async () => {
            await api('PATCH', `/items/${it.id}`, { price_paise: c.pricePaise, expected_version: it.version });
            say('Daam badal diya.');
            await refreshData();
          } });
          return;
        }
        case 'REPORT':
        case 'TOP_ITEMS': {
          if (!shop.permissions.includes('report.full')) {
            const r = await api('GET', '/reports/summary?period=today');
            say(`Aaj ${r.bills} bill.`);
            break;
          }
          const period = c.period;
          const r = await api('GET', `/reports/summary?period=${period}`);
          if (c.intent === 'TOP_ITEMS') say(`Sabse zyada: ${r.top_by_value.slice(0, 3).map((x: any) => x.name).join(', ') || 'kuch nahi'}.`);
          else if (c.metric === 'profit' && r.profit) say(`Andaazan munafa ${rs(r.profit.estimated_profit_paise)}.`);
          else say(`${r.bills} bill, bikri ${rs(r.net_sales_paise)}.`);
          break;
        }
        case 'HELP':
          say('Boliye: "do kilo atta ek maggi", "total", "bill complete karo", "Sharma ji ke khaate mein", "atta kitna bacha", "aaj kitna bika".');
          break;
        case 'UNKNOWN':
          say('Samjha nahi. Phir se boliye.');
          break;
      }
    }
    setDraft(d);
  };

  /** Run one or more texts as a single command list (so the draft threads through all of them). */
  const handleText = async (...texts: string[]) => {
    texts = texts.map((t) => t.trim()).filter(Boolean);
    if (!texts.length) return;
    setErr(null);
    setLog((l) => [...l.slice(-30), { who: 'you', text: texts.join(' · ') }]);
    const cmds = texts.flatMap((t) => parseCommand(t).commands);
    const real = cmds.filter((c) => c.intent !== 'UNKNOWN');
    const toRun = real.length ? real : cmds.slice(0, 1);
    // While a medium-risk action is counting down, "ruko"/"cancel" stops it.
    if (pending && toRun[0]?.intent !== 'CONFIRM' && toRun[0]?.intent !== 'DENY') cancelPending(true);
    try {
      await run(toRun);
    } catch (e) {
      setErr(e);
      if (e instanceof ApiError) say(e.message);
    }
  };

  /** Add the waiting list (plus an optional command said with/after it) to the bill. */
  const flushHeard = async (extra?: string) => {
    const list = heardRef.current.join(' ');
    setHeard([]);
    await handleText(list, ...(extra ? [extra] : []));
  };

  const handleVoice = async (text: string) => {
    if (!listMode || pending) return handleText(text);
    const n = normalise(text);
    const doneM = LIST_DONE.exec(n);
    if (doneM) {
      const before = n.slice(0, doneM.index).trim();
      if (before) heardRef.current = [...heardRef.current, before];
      if (!heardRef.current.length) return handleText(text); // nothing waiting: "done" keeps its usual meaning (= haan)
      setLog((l) => [...l.slice(-30), { who: 'app', text: 'List jod raha hoon…' }]);
      return flushHeard();
    }
    if (LIST_CANCEL.test(n) && heardRef.current.length) {
      setHeard([]);
      return say('List hata di. Phir se boliye.');
    }
    const cmds = parseCommand(text).commands;
    const itemsOnly = cmds.every((c) => c.intent === 'ADD_TO_BILL' || c.intent === 'UNKNOWN');
    if (itemsOnly) {
      setHeard([...heardRef.current, text]);
      return;
    }
    // A command ("total", "cash", "bas", "Sharma ji ke khaate mein"...): add what is waiting first, then do it.
    if (heardRef.current.length) return flushHeard(text);
    return handleText(text);
  };
  // The mic callback is created once; always call the latest handler so it sees the current bill.
  const voiceRef = useRef(handleVoice);
  voiceRef.current = handleVoice;

  const confirmPending = async () => {
    const p = pending;
    if (!p || p.kind !== 'confirm') return;
    if (autoTimer.current) clearTimeout(autoTimer.current);
    setPending(null);
    try {
      await p.run();
    } catch (e) {
      setErr(e);
    }
  };
  const cancelPending = (silent = false) => {
    if (autoTimer.current) clearTimeout(autoTimer.current);
    if (pending && !silent) say('Theek hai, nahi kiya.');
    setPending(null);
  };
  // Medium risk auto-applies after 2 s unless cancelled (spec 5.6). High risk waits for "haan".
  useEffect(() => {
    if (pending?.kind === 'confirm' && pending.risk === 'medium') {
      say(pending.text);
      autoTimer.current = setTimeout(() => void confirmPending(), 2000);
    } else if (pending?.kind === 'confirm') say(`${pending.text} Haan ya nahi?`);
    return () => {
      if (autoTimer.current) clearTimeout(autoTimer.current);
    };
  }, [pending]);

  const toggleMic = () => {
    if (listening) {
      listener.current?.stop();
      listener.current = null;
      setListening(false);
      setInterim('');
      if (heardRef.current.length) void flushHeard(); // stopping the mic = list done
      return;
    }
    listener.current = listen({
      lang: settings.language === 'en' ? 'en-IN' : 'hi-IN',
      onPhrase: (t) => {
        setInterim('');
        void voiceRef.current(t);
      },
      onInterim: setInterim,
      onState: setListening,
      onError: (m) => setErr(new Error(m)),
    });
  };

  const pick = async (itemId: string) => {
    if (pending?.kind !== 'choose') return;
    const item = items.find((i) => i.id === itemId)!;
    const { phrase, rest } = pending;
    setPending(null);
    // Learn what the shopkeeper calls this item.
    api('POST', `/items/${item.id}/aliases`, { alias: phrase.query, source: 'learned' }).then(refreshData).catch(() => {});
    const r = addPhrase(draft, phrase, item);
    if (typeof r === 'string') return say(r);
    setDraft(r);
    say(`${item.name} jod diya.`);
    if (rest.length) await run(rest, r);
  };

  if (done) return <Receipt done={done} shop={shopInfo} onNew={() => (setDone(null), refreshData())} />;

  return (
    <div className="billing">
      <section className="bill-lines" aria-label="Current bill">
        {held.length > 0 && (
          <div className="held">
            Ruke bill: {held.map((h, i) => (
              <button key={i} onClick={() => void run([{ intent: 'RESUME_BILL', label: h.label ?? '' }])}>{h.label}</button>
            ))}
          </div>
        )}
        {draft.lines.length === 0 && <p className="muted center">Mic dabaiye aur boliye: “do kilo atta, ek surf, teen maggi”</p>}
        {draft.lines.map((l, i) => (
          <div className="line" key={l.item_id + i}>
            <div>
              <strong>{l.name}</strong>
              <div className="muted small">{qtyText(l.qty_milli, l.unit)} × {rs(l.price_paise)}{l.price_paise !== l.list_price_paise && ' (custom)'}</div>
            </div>
            <div className="line-actions">
              <span>{rs(comp.lines[i]?.line_total_paise ?? 0)}</span>
              <button aria-label={`Remove ${l.name}`} onClick={() => setDraft({ ...draft, lines: draft.lines.filter((_, j) => j !== i) })}>✕</button>
            </div>
          </div>
        ))}
        {draft.discount_paise > 0 && <div className="line"><span>Discount</span><span>−{rs(draft.discount_paise)}</span></div>}
        {comp.round_off_paise !== 0 && <div className="line muted"><span>Round off</span><span>{rs(comp.round_off_paise)}</span></div>}
        {customer && <div className="line"><span>Customer</span><span>{customer.name}</span></div>}
      </section>

      <div className="total-bar">
        <div>
          <div className="muted small">Total</div>
          <div className="total">{rs(comp.total_paise)}</div>
        </div>
        <Button big disabled={!draft.lines.length} onClick={() => setPaying(true)}>Complete</Button>
      </div>

      <div className="voice-row">
        {speechSupported() ? (
          <button className={`mic ${listening ? 'on' : ''}`} onClick={toggleMic} aria-pressed={listening} aria-label={listening ? 'Stop listening' : 'Start listening'}>
            🎤
          </button>
        ) : (
          <p className="muted small">Is browser mein voice nahi hai (Chrome use karein). Neeche likh kar bhi chalega.</p>
        )}
        <form className="typed" onSubmit={(e) => { e.preventDefault(); if (typed.trim()) void handleText(typed.trim()); setTyped(''); }}>
          <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="ya yahan likhiye…" maxLength={300} aria-label="Type a command" />
          <Button type="submit" kind="ghost">↵</Button>
        </form>
      </div>
      {speechSupported() && (
        <label className="list-toggle small">
          <input type="checkbox" checked={listMode} onChange={(e) => { setListMode(e.target.checked); if (!e.target.checked && heardRef.current.length) void flushHeard(); }} />
          Poori list bolo, phir <strong>"done"</strong> bolo
        </label>
      )}
      {heard.length > 0 && (
        <div className="heard" aria-live="polite">
          <div className="small muted">Sun liya (abhi bill mein nahi). Aur boliye, ya "done" boliye:</div>
          {heard.map((h, i) => (
            <div key={i} className="heard-row">
              <span>{h}</span>
              <button type="button" aria-label={`${h} hatao`} onClick={() => setHeard(heard.filter((_, j) => j !== i))}>✕</button>
            </div>
          ))}
          <div className="row">
            <Button onClick={() => void flushHeard()}>✓ Done, bill mein jodo</Button>
            <Button kind="ghost" onClick={() => setHeard([])}>Sab hatao</Button>
          </div>
        </div>
      )}
      {interim && <p className="interim" aria-live="polite">{interim}</p>}
      <ErrorText error={err} />
      <div className="log" aria-live="polite">
        {log.slice(-6).map((m, i) => <div key={i} className={m.who}>{m.text}</div>)}
      </div>
      <div className="quick">
        <Button kind="ghost" onClick={() => void run([{ intent: 'UNDO' }])}>↶ Undo</Button>
        <Button kind="ghost" onClick={() => void run([{ intent: 'HOLD_BILL' }])}>Rok do</Button>
        <Button kind="ghost" onClick={() => void run([{ intent: 'CLEAR_BILL' }])}>Clear</Button>
        <ItemSearch items={items} onAdd={(it) => { const r = addPhrase(draft, { query: it.name, qty: {} }, it); if (typeof r !== 'string') setDraft(r); }} />
      </div>

      {pending?.kind === 'confirm' && (
        <Modal title={pending.risk === 'high' ? 'Pakka?' : 'Theek hai?'} onClose={() => cancelPending()}>
          <p className="big-text">{pending.text}</p>
          {pending.risk === 'medium' && <p className="muted small">2 second mein apne aap ho jayega. “Ruko” bolein roakne ke liye.</p>}
          <div className="row">
            <Button big onClick={() => void confirmPending()}>Haan</Button>
            <Button big kind="ghost" onClick={() => cancelPending()}>Nahi</Button>
          </div>
        </Modal>
      )}
      {pending?.kind === 'choose' && (
        <Modal title={`“${pending.phrase.query}” — kaun sa?`} onClose={() => setPending(null)}>
          <div className="cards">
            {pending.candidates.map((c) => (
              <button key={c.id} className="pick" onClick={() => void pick(c.id)}>
                {c.name}
                <span className="muted small">{rs(items.find((i) => i.id === c.id)?.price_paise ?? 0)}</span>
              </button>
            ))}
          </div>
          <Button kind="ghost" onClick={() => setPending({ kind: 'unknown', phrase: pending.phrase })}>Naya item</Button>
        </Modal>
      )}
      {pending?.kind === 'unknown' && (
        <QuickAdd
          name={pending.phrase.query}
          onClose={() => setPending(null)}
          onCreated={async (it) => {
            setPending(null);
            await refreshData();
            const r = addPhrase(draft, pending.phrase, it);
            if (typeof r !== 'string') setDraft(r);
            say(`${it.name} bana diya aur jod diya.`);
          }}
        />
      )}
      {paying && (
        <PaySheet
          total={comp.total_paise}
          draft={draft}
          customers={customers}
          shop={shopInfo}
          onCustomer={(id) => setDraft({ ...draft, customer_id: id }, false)}
          onClose={() => setPaying(false)}
          onDone={(res) => {
            setPaying(false);
            setDraft(empty(), false);
            undo.current = [];
            setDone(res);
            say(`Bill ho gaya. ${rs(res.bill.total_paise)}${res.change_due_paise ? `. ${rs(res.change_due_paise)} wapas dena hai` : ''}`);
          }}
        />
      )}
    </div>
  );

  function totalOf(d: Draft) {
    try {
      return computeBill(d.lines.map((l) => ({ qty_milli: l.qty_milli, unit_price_paise: l.price_paise })), d.discount_paise, { roundOff: settings.round_off }).total_paise;
    } catch {
      return 0;
    }
  }
}

function ItemSearch({ items, onAdd }: { items: Item[]; onAdd: (i: Item) => void }) {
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

function QuickAdd({ name, onClose, onCreated }: { name: string; onClose: () => void; onCreated: (i: Item) => void }) {
  const [n, setN] = useState(name.replace(/\b\w/g, (m) => m.toUpperCase()));
  const [price, setPrice] = useState('');
  const [unit, setUnit] = useState<'pcs' | 'kg' | 'l'>('pcs');
  const [err, setErr] = useState<unknown>(null);
  return (
    <Modal title="Naya item" onClose={onClose}>
      <Field label="Naam"><input value={n} maxLength={60} onChange={(e) => setN(e.target.value)} /></Field>
      <Field label="Daam (₹ per piece / kg / litre)"><input inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} /></Field>
      <div className="seg">
        {(['pcs', 'kg', 'l'] as const).map((u) => <button key={u} className={unit === u ? 'on' : ''} onClick={() => setUnit(u)}>{u}</button>)}
      </div>
      <ErrorText error={err} />
      <Button big disabled={toPaise(price) === null || !n.trim()} onClick={async () => {
        try {
          const r = await api('POST', '/items', { name: n, unit, price_paise: toPaise(price), aliases: [name].filter((a) => a.length <= 40), needs_details: true });
          onCreated(r.item);
        } catch (e) {
          setErr(e);
        }
      }}>Banao</Button>
    </Modal>
  );
}

function PaySheet(p: {
  total: number; draft: Draft; customers: Customer[]; shop: any; onCustomer: (id: string | null) => void; onClose: () => void; onDone: (r: any) => void;
}) {
  const [mode, setMode] = useState<'cash' | 'upi' | 'card' | 'credit'>('cash');
  const [tendered, setTendered] = useState('');
  const [qr, setQr] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [limitHit, setLimitHit] = useState<any>(null);
  const clientId = useRef(newId());
  useEffect(() => {
    const h = (e: Event) => {
      const d = (e as CustomEvent).detail;
      setMode(d.mode);
      if (d.tendered) setTendered(String(d.tendered / 100));
    };
    window.addEventListener('vs-pay', h);
    return () => window.removeEventListener('vs-pay', h);
  }, []);
  useEffect(() => {
    if (mode !== 'upi' || !p.shop?.upi_vpa) return setQr(null);
    if (!/^[A-Za-z0-9._-]{2,}@[A-Za-z0-9.-]{2,}$/.test(p.shop.upi_vpa)) return setQr(null);
    const q = new URLSearchParams({ pa: p.shop.upi_vpa, pn: String(p.shop.name).slice(0, 40), am: (p.total / 100).toFixed(2), cu: 'INR' });
    QRCode.toDataURL(`upi://pay?${q.toString()}`, { margin: 1, width: 240 }).then(setQr, () => setQr(null));
  }, [mode, p.total, p.shop]);

  const tenderPaise = toPaise(tendered);
  const submit = async (override = false) => {
    setErr(null);
    setBusy(true);
    try {
      const body: any = {
        client_id: clientId.current,
        customer_id: p.draft.customer_id,
        lines: p.draft.lines.map((l) => ({ item_id: l.item_id, qty_milli: l.qty_milli, ...(l.price_paise !== l.list_price_paise ? { unit_price_paise: l.price_paise } : {}) })),
        ...(p.draft.discount_paise ? { discount_paise: p.draft.discount_paise } : {}),
        payments: [{ mode, amount_paise: p.total, ...(mode === 'cash' && tenderPaise && tenderPaise >= p.total ? { tendered_paise: tenderPaise } : {}) }],
        ...(override ? { override_credit_limit: true } : {}),
      };
      const r = await api('POST', '/bills', body);
      if (mode === 'upi') {
        const pay = r.bill.payments[0];
        r.upi_payment_id = pay.id;
      }
      p.onDone(r);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'CREDIT_LIMIT') setLimitHit(e.data);
      else setErr(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`Payment ${rs(p.total)}`} onClose={p.onClose}>
      <div className="seg">
        {(['cash', 'upi', 'card', 'credit'] as const).map((m) => (
          <button key={m} className={mode === m ? 'on' : ''} onClick={() => setMode(m)}>{m === 'credit' ? 'Udhaar' : m.toUpperCase()}</button>
        ))}
      </div>
      {mode === 'cash' && (
        <>
          <Field label="Kitne diye (₹)"><input inputMode="decimal" value={tendered} onChange={(e) => setTendered(e.target.value)} /></Field>
          {tenderPaise !== null && tenderPaise >= p.total && <p className="big-text">Wapas: {rs(tenderPaise - p.total)}</p>}
        </>
      )}
      {mode === 'upi' && (
        <>
          {qr ? <img src={qr} alt={`UPI QR for ${rs(p.total)}`} className="qr" /> : <p className="muted">UPI ID set nahi hai (More → Dukaan).</p>}
          {p.shop?.upi_vpa && <p className="small">To: <strong>{p.shop.upi_vpa}</strong></p>}
          <p className="warn small">Customer ka screenshot proof nahi hai. Apne UPI app / soundbox mein paisa aaya, tabhi “Received” dabayein.</p>
        </>
      )}
      {mode === 'credit' && (
        <Field label="Customer">
          <select value={p.draft.customer_id ?? ''} onChange={(e) => p.onCustomer(e.target.value || null)}>
            <option value="">— chuniye —</option>
            {p.customers.map((c) => <option key={c.id} value={c.id}>{c.name} ({rs(c.balance_paise)})</option>)}
          </select>
        </Field>
      )}
      {mode === 'credit' && p.draft.customer_id && (() => {
        const c = p.customers.find((x) => x.id === p.draft.customer_id)!;
        return <p>Purana {rs(c.balance_paise)} + yeh bill {rs(p.total)} = <strong>{rs(c.balance_paise + p.total)}</strong></p>;
      })()}
      {limitHit && (
        <div className="warn">
          <p>Credit limit {rs(limitHit.limit_paise)} se zyada ho jayega ({rs(limitHit.new_balance_paise)}).</p>
          <Button kind="danger" onClick={() => void submit(true)}>Malik ke PIN se aage badho</Button>
        </div>
      )}
      <ErrorText error={err} />
      <Button big disabled={busy || (mode === 'credit' && !p.draft.customer_id)} onClick={() => void submit()}>
        {mode === 'upi' ? 'Received ✓' : 'Bill pakka karo'}
      </Button>
    </Modal>
  );
}

function Receipt({ done, shop, onNew }: { done: any; shop: any; onNew: () => void }) {
  const b = done.bill;
  const [upiOk, setUpiOk] = useState(false);
  useEffect(() => {
    if (done.upi_payment_id) api('POST', `/payments/${done.upi_payment_id}/confirm`, { status: 'confirmed' }).then(() => setUpiOk(true)).catch(() => {});
  }, []);
  return (
    <div className="card receipt">
      <h2>{shop?.name}</h2>
      <p className="muted small">{b.invoice_no} · {new Date(b.completed_at).toLocaleString('en-IN')}</p>
      {b.lines.map((l: any) => (
        <div className="line" key={l.id}><span>{l.item_name} × {qtyText(l.qty_milli, l.unit)}</span><span>{rs(l.line_total_paise)}</span></div>
      ))}
      {b.discount_paise > 0 && <div className="line"><span>Discount</span><span>−{rs(b.discount_paise)}</span></div>}
      {b.round_off_paise !== 0 && <div className="line"><span>Round off</span><span>{rs(b.round_off_paise)}</span></div>}
      <div className="line total"><span>Total</span><span>{rs(b.total_paise)}</span></div>
      {done.change_due_paise > 0 && <p className="big-text">Wapas dena: {rs(done.change_due_paise)}</p>}
      {done.customer_balance_paise !== undefined && <p>Udhaar ab: {rs(done.customer_balance_paise)}</p>}
      {done.upi_payment_id && <p className="small">{upiOk ? 'UPI received ✓' : 'UPI…'}</p>}
      {shop?.bill_footer && <p className="muted small center">{shop.bill_footer}</p>}
      <div className="row no-print">
        <WhatsAppButton path={`/whatsapp/bills/${b.id}`} label="WhatsApp raseed" />
        <Button kind="ghost" onClick={() => window.print()}>Print / PDF</Button>
        <Button onClick={onNew}>Naya bill</Button>
      </div>
    </div>
  );
}
