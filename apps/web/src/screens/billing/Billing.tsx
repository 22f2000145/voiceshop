// Billing screen: voice / typed commands → draft bill → payment → receipt.
// Voice text goes through the shared parser in packages/core (parseCommand → resolveQty), see docs/voice.md.
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  computeBill, costPerBaseUnit, LIST_CANCEL, LIST_DONE, isUnclear, joinHeard, matchCustomer, matchItem, matchPhrase, needsSanityConfirm, normalise, parseCommand, pickTranscript, resolveQty, schemas, unitLooksMissing,
  type CatalogueEntry, type Command, type ItemPhrase,
} from '@voiceshop/core';
import { api, ApiError, newId } from '../../api';
import { Button, ErrorText, Modal, qtyText, rs } from '../../ui';
import type { Me } from '../../App';
import type { Customer, Item } from '../../types';
import { listen, speak, speechSupported, type Listener } from '../../voice';
import { empty, load, save, type Draft } from './draft';
import { ItemSearch, QuickAdd } from './ItemSearch';
import { Chat } from '../../Chat';
import { QtyCard, reviewPhrase, ReviewSheet, type ReviewRow } from './ReviewSheet';
import { PaySheet, type PayMode, type PayWith } from './PaySheet';
import { Receipt } from './Receipt';

/** `rest` = what still has to happen after this card; closing a card never throws the other items away. */
type Pending =
  | { kind: 'confirm'; text: string; risk: 'medium' | 'high'; run: () => Promise<void> | void; rest?: Command[] }
  | { kind: 'choose'; phrase: ItemPhrase; candidates: Array<{ id: string; name: string }>; rest: Command[] }
  | { kind: 'unknown'; phrase: ItemPhrase; rest: Command[] }
  | { kind: 'qty'; phrase: ItemPhrase; item: Item; message: string; rest: Command[] }
  | { kind: 'review'; rows: ReviewRow[]; rest: Command[] };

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
  const [paying, setPayingState] = useState(false);
  const [payWith, setPayWith] = useState<PayWith | null>(null);
  const setPaying = (on: boolean) => { setPayingState(on); if (!on) setPayWith(null); };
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

  // latest values for code that resumes after an AI reply
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const pendingRef = useRef(pending);
  pendingRef.current = pending;

  const [thinking, setThinking] = useState(false);
  const thinkingRef = useRef(false);

  const setDraft = (d: Draft, recordUndo = true) => {
    if (recordUndo) undo.current = [...undo.current.slice(-24), draftRef.current];
    draftRef.current = d;
    setDraftState(d);
    save(draftKey, d);
  };
  const say = (text: string) => {
    setLog((l) => [...l.slice(-60), { who: 'app', text }]);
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

  /** One card for one phrase the rules could not add by themselves. */
  const askAbout = (p: ItemPhrase, rest: Command[], prefix: string) => {
    const m = matchPhrase(p, catalogue);
    const item = m.kind === 'ok' ? items.find((i) => i.id === m.id) : undefined;
    if (!item) {
      if (m.kind === 'choose') setPending({ kind: 'choose', phrase: p, candidates: m.candidates, rest });
      else setPending({ kind: 'unknown', phrase: p, rest });
      say(`${prefix}${p.query}: ${m.kind === 'choose' ? 'kaun sa?' : 'list mein nahi hai.'}`);
      return;
    }
    const r = addPhrase(draftRef.current, p, item);
    if (typeof r === 'string') {
      setPending({ kind: 'qty', phrase: p, item, message: r, rest });
      say(`${prefix}${item.name} kitna?`);
      return;
    }
    const line = r.lines.find((l) => l.item_id === item.id)!;
    const n = (p.qty.milli ?? 0) / 1000;
    const small = item.unit === 'kg' ? 'gram' : 'ml';
    const hint = unitLooksMissing(p.qty, item) ? ` ${n} ${small} chahiye to "${n} ${small}" bolein.` : '';
    if (prefix) say(prefix);
    setPending({
      kind: 'confirm', risk: 'high', rest, text: `${item.name} ${qtyText(line.qty_milli, item.unit)}: itna sahi hai?${hint}`,
      run: () => {
        const now = addPhrase(draftRef.current, p, item);
        if (typeof now === 'string') return say(now);
        setDraft(now);
        if (rest.length) return run(rest, now);
        say(`${item.name} jod diya. Total ${rs(totalOf(now))}`);
      },
    });
  };

  const run = async (cmds: Command[], d0: Draft = draftRef.current): Promise<void> => {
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
          // Add everything that is clear, then ask about the rest one card at a time.
          const added: string[] = [];
          const ask: ItemPhrase[] = [];
          for (const p of c.items) {
            const m = matchPhrase(p, catalogue);
            const item = m.kind === 'ok' ? items.find((i) => i.id === m.id) : undefined;
            const r = item && addPhrase(d, p, item);
            const line = item && r && typeof r !== 'string' ? r.lines.find((l) => l.item_id === item.id) : undefined;
            if (!item || !r || typeof r === 'string' || !line || unitLooksMissing(p.qty, item) || needsSanityConfirm({ qty_milli: line.qty_milli })) {
              ask.push(p);
              continue;
            }
            d = r;
            added.push(`${item.name} ${qtyText(line.qty_milli, item.unit)}`);
          }
          if (ask.length) {
            setDraft(d);
            const after: Command[] = ask.length > 1 ? [{ intent: 'ADD_TO_BILL', items: ask.slice(1) }, ...rest] : rest;
            askAbout(ask[0]!, after, added.length ? `${added.join(', ')} jod diya. ` : '');
            return;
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
          // the sheet may not be open yet, so the spoken mode goes in as a prop (an event would be lost)
          setPayWith({ mode: c.intent.slice(4).toLowerCase() as PayMode, ...(c.intent === 'PAY_CASH' && c.tenderedPaise ? { tenderedPaise: c.tenderedPaise } : {}) });
          setPaying(true);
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
          setPending({ kind: 'unknown', phrase: { query: c.name, qty: {} }, rest });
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

  /**
   * Ask the AI about a list the rules could not fully place. True = a review sheet is showing.
   * Rules win where they are sure; the AI fills the gaps; the sheet never has fewer rows than the rules heard.
   */
  const tryAi = async (text: string, phrases: ItemPhrase[], rest: Command[]): Promise<boolean> => {
    if (!settings.ai_enabled) return false;
    setThinking((thinkingRef.current = true));
    try {
      const r = await api<{ items: Array<{ said: string; item_id: string | null; qty: ItemPhrase['qty'] | null }> }>('POST', '/ai/voice', { text: text.slice(0, 1000) });
      if (!r.items.length) return false;
      const row = (said: string, item: Item | undefined, qty: ItemPhrase['qty'] | null): ReviewRow => {
        const q = item && qty ? resolveQty(qty, item) : undefined;
        const odd = !!item && !!qty && unitLooksMissing(qty, item); // "500 doodh" must not become 500 L
        return { said, item_id: item?.id ?? '', qty: q?.ok && !odd ? String(q.qty_milli / 1000) : '', ...(qty ? { spoken: qty } : {}) };
      };
      const rows: ReviewRow[] = r.items.map((x) => {
        const item = items.find((i) => i.id === x.item_id);
        const sounds = item && matchItem(x.said, [{ id: item.id, name: item.name, aliases: item.aliases.map((a) => a.alias) }]).candidates.length > 0;
        return { ...row(x.said, item, x.qty), guess: !!item && !sounds };
      });
      for (const p of phrases) {
        const m = isUnclear(p, catalogue) ? null : matchPhrase(p, catalogue);
        const item = m?.kind === 'ok' ? items.find((i) => i.id === m.id) : undefined;
        if (!item) continue;
        const sure = row(p.query, item, p.qty);
        const same = rows.find((x) => x.item_id === item.id);
        if (!same) rows.push(sure);
        else if (sure.qty && rows.filter((x) => x.item_id === item.id).length === 1) same.qty = sure.qty;
      }
      for (const p of phrases) if (rows.length < phrases.length && !rows.some((x) => x.said === p.query)) rows.push(row(p.query, undefined, p.qty));
      if (pendingRef.current) return false;
      setPending({ kind: 'review', rows, rest });
      say('Maine yeh samjha. Dekh kar jodiye.');
      return true;
    } catch {
      setLog((l) => [...l.slice(-60), { who: 'app', text: 'AI abhi nahi mila, apne aap koshish kar raha hoon.' }]);
      return false; // AI is optional: carry on with the normal cards
    } finally {
      setThinking((thinkingRef.current = false));
    }
  };

  const acceptReview = async (rows: ReviewRow[], learn: Array<{ id: string; said: string }>) => {
    if (pending?.kind !== 'review') return;
    const { rest } = pending;
    let d = draftRef.current;
    const added: string[] = [];
    for (const x of rows) {
      const item = items.find((i) => i.id === x.item_id)!;
      const next = addPhrase(d, reviewPhrase(x, item), item);
      if (typeof next === 'string') return say(next); // the sheet has already checked; keep it open
      d = next;
      added.push(item.name);
    }
    setPending(null);
    setDraft(d);
    for (const l of learn) api('POST', `/items/${l.id}/aliases`, { alias: l.said, source: 'learned' }).then(refreshData).catch(() => {});
    say(`${added.join(', ')} jod diya. Total ${rs(totalOf(d))}`);
    if (rest.length) await run(rest, d);
  };

  /** Run one or more texts as a single command list (so the draft threads through all of them). */
  const handleText = async (...texts: string[]) => {
    texts = texts.map((t) => t.trim()).filter(Boolean);
    if (!texts.length) return;
    setErr(null);
    setLog((l) => [...l.slice(-60), { who: 'you', text: texts.join(' · ') }]);
    const cmds = texts.flatMap((t) => parseCommand(t).commands);
    const real = cmds.filter((c) => c.intent !== 'UNKNOWN');
    const toRun = real.length ? real : cmds.slice(0, 1);
    if (!shopInfo) {
      // the item list is still loading: nothing could be matched yet, so keep the words
      setHeard([...heardRef.current, ...texts]);
      return say('Item list aa rahi hai. Ek second ruk kar "done" boliye.');
    }
    const p = pendingRef.current;
    const answer = toRun[0]?.intent === 'CONFIRM' || toRun[0]?.intent === 'DENY';
    if (p?.kind === 'choose' && !answer) {
      // saying the name answers the "kaun sa?" card
      const m = matchItem(normalise(texts.join(' ')), p.candidates.map((x) => ({ id: x.id, name: x.name, aliases: items.find((i) => i.id === x.id)?.aliases.map((a) => a.alias) ?? [] })));
      if (m.best && !m.ambiguous && m.best.score >= 0.9) return pick(m.best.id);
    }
    if (!answer && (thinkingRef.current || (p && (p.kind !== 'confirm' || p.rest)))) {
      // a card is open: keep what was said for afterwards instead of losing it or the card
      setHeard([...heardRef.current, ...texts]);
      return;
    }
    // While a medium-risk action is counting down, any other command stops it.
    if (p && !answer) cancelPending(true);
    const adds = toRun[0]?.intent === 'ADD_TO_BILL' ? toRun[0].items : [];
    const unclear = toRun[0]?.intent === 'UNKNOWN' || adds.some((x) => isUnclear(x, catalogue));
    if (unclear && !answer && (await tryAi(texts.join(', '), adds, toRun[0]?.intent === 'ADD_TO_BILL' ? toRun.slice(1) : []))) return;
    try {
      await run(toRun, draftRef.current);
    } catch (e) {
      setErr(e);
      if (e instanceof ApiError) say(e.message);
    }
  };

  /** Add the waiting list (plus an optional command said with/after it) to the bill. */
  const flushHeard = async (extra?: string) => {
    const list = joinHeard(heardRef.current, catalogue);
    setHeard([]);
    await handleText(list, ...(extra ? [extra] : []));
  };

  const handleVoice = async (text: string) => {
    if (!listMode || pendingRef.current) return handleText(text);
    const n = normalise(text);
    const doneM = LIST_DONE.exec(n);
    if (doneM) {
      const before = n.slice(0, doneM.index).trim();
      if (before) heardRef.current = [...heardRef.current, before];
      if (!heardRef.current.length) return handleText(text); // nothing waiting: "done" keeps its usual meaning (= haan)
      setLog((l) => [...l.slice(-60), { who: 'app', text: 'List jod raha hoon…' }]);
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
  const flushRef = useRef(flushHeard);
  flushRef.current = flushHeard;
  const catalogueRef = useRef(catalogue);
  catalogueRef.current = catalogue;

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
    const rest = pendingRef.current?.rest?.filter((c) => c.intent === 'ADD_TO_BILL') ?? [];
    if (pendingRef.current && !silent) say('Theek hai, nahi kiya.');
    setPending(null);
    pendingRef.current = null;
    if (!silent && rest.length) void run(rest); // the other items still get their turn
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
      return;
    }
    listener.current = listen({
      lang: settings.language === 'en' ? 'en-IN' : 'hi-IN',
      onPhrase: (alts) => void voiceRef.current(pickTranscript(alts, catalogueRef.current)),
      onInterim: setInterim,
      onState: setListening,
      onStopped: () => { if (heardRef.current.length) void flushRef.current(); }, // stopping the mic = list done, once the last words are in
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
    const r = addPhrase(draftRef.current, phrase, item);
    if (typeof r === 'string') return setPending({ kind: 'qty', phrase, item, message: r, rest });
    setDraft(r);
    if (!rest.length) return say(`${item.name} jod diya. Total ${rs(totalOf(r))}`);
    await run(rest, r);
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
          <span>Poori list bolo, phir <strong>"done"</strong> bolo</span>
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
      <ErrorText error={err} />
      <Chat messages={log} live={interim} thinking={thinking} />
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
        <Modal title={`“${pending.phrase.query}”: kaun sa?`} onClose={() => cancelPending()}>
          <div className="cards">
            {pending.candidates.map((c) => (
              <button key={c.id} className="pick" onClick={() => void pick(c.id)}>
                {c.name}
                <span className="muted small">{rs(items.find((i) => i.id === c.id)?.price_paise ?? 0)}</span>
              </button>
            ))}
          </div>
          <div className="row">
            <Button kind="ghost" onClick={() => setPending({ kind: 'unknown', phrase: pending.phrase, rest: pending.rest })}>Naya item</Button>
            <Button kind="ghost" onClick={() => cancelPending()}>Chhod do</Button>
          </div>
        </Modal>
      )}
      {pending?.kind === 'unknown' && (
        <QuickAdd
          key={pending.phrase.query}
          name={pending.phrase.query}
          onClose={() => cancelPending()}
          onCreated={async (it) => {
            const { phrase, rest } = pending;
            setPending(null);
            await refreshData();
            const r = addPhrase(draftRef.current, phrase, it);
            if (typeof r === 'string') return setPending({ kind: 'qty', phrase, item: it, message: r, rest });
            setDraft(r);
            say(`${it.name} bana diya aur jod diya.`);
            if (rest.length) await run(rest, r);
          }}
        />
      )}
      {pending?.kind === 'qty' && (
        <QtyCard
          key={pending.item.id + pending.phrase.query}
          item={pending.item}
          message={pending.message}
          onClose={() => cancelPending()}
          onSave={(qty) => {
            const { item, rest } = pending;
            const r = addPhrase(draftRef.current, reviewPhrase({ said: '', item_id: item.id, qty }, item), item);
            if (typeof r === 'string') return setPending({ ...pending, message: r });
            setPending(null);
            setDraft(r);
            if (rest.length) void run(rest, r);
            else say(`${item.name} jod diya. Total ${rs(totalOf(r))}`);
          }}
        />
      )}
      {pending?.kind === 'review' && <ReviewSheet rows={pending.rows} items={items} onClose={() => cancelPending()} onAccept={acceptReview} />}
      {paying && (
        <PaySheet
          total={comp.total_paise}
          draft={draft}
          customers={customers}
          shop={shopInfo}
          want={payWith}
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
