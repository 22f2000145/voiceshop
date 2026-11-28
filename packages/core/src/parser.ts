// Deterministic rule-based parser for Hindi / English / Hinglish shop commands.
// Input: raw transcript. Output: one or more commands with entities. Pure, offline, fast.

import { normalise, squash } from './normalize';
import { isNumberWord, readNumber } from './numbers';

export type SpokenUnit = 'kg' | 'g' | 'l' | 'ml' | 'pcs' | 'dozen' | 'peti' | 'bora' | 'box' | 'packet';

export interface QtySpec {
  /** spoken number in thousandths (1.5 → 1500); undefined = not said (means 1) */
  milli?: number;
  unit?: SpokenUnit;
  /** amount-based: "100 rupaye ka tel" */
  amountPaise?: number;
}

export interface ItemPhrase {
  query: string;
  qty: QtySpec;
}

export type Period = 'today' | 'yesterday' | '7d' | '30d' | 'this_month' | 'last_month' | 'this_week' | 'last_week' | 'fy';
export type AdjustReason = 'damage' | 'expiry' | 'theft' | 'self_use';
export type ExpenseCategory = 'rent' | 'electricity' | 'salary' | 'transport' | 'tea_snacks' | 'repair' | 'other';

export type Command =
  | { intent: 'ADD_TO_BILL'; items: ItemPhrase[] }
  | { intent: 'SET_QTY'; item: string; qty: QtySpec }
  | { intent: 'REMOVE_LINE'; item: string }
  | { intent: 'DISCOUNT'; amountPaise?: number; percentBp?: number; item?: string }
  | { intent: 'CUSTOM_PRICE'; item: string; pricePaise: number }
  | { intent: 'TOTAL' }
  | { intent: 'COMPLETE_BILL' }
  | { intent: 'PAY_CASH'; tenderedPaise?: number }
  | { intent: 'PAY_UPI' }
  | { intent: 'PAY_CARD' }
  | { intent: 'PAY_CREDIT'; customer?: string }
  | { intent: 'HOLD_BILL'; label?: string }
  | { intent: 'RESUME_BILL'; label?: string }
  | { intent: 'CLEAR_BILL' }
  | { intent: 'RETURN'; items: ItemPhrase[] }
  | { intent: 'STOCK_IN'; items: ItemPhrase[]; unitCost?: { pricePaise: number; unit?: SpokenUnit } }
  | { intent: 'STOCK_ADJUST'; items: ItemPhrase[]; reason: AdjustReason }
  | { intent: 'STOCK_CHECK'; item: string }
  | { intent: 'STOCK_UPDATE' }
  | { intent: 'ADD_ITEM'; name: string; pricePaise?: number; qty?: QtySpec }
  | { intent: 'PRICE_CHANGE'; item: string; pricePaise: number }
  | { intent: 'CREDIT_PAYMENT'; customer: string; amountPaise: number }
  | { intent: 'CREDIT_BALANCE'; customer: string }
  | { intent: 'EXPENSE'; category: ExpenseCategory; amountPaise: number; note: string }
  | { intent: 'REPORT'; period: Period; metric: 'sales' | 'profit' }
  | { intent: 'TOP_ITEMS'; period: Period }
  | { intent: 'REORDER' }
  | { intent: 'CONFIRM' }
  | { intent: 'DENY' }
  | { intent: 'UNDO' }
  | { intent: 'HELP' }
  | { intent: 'UNKNOWN' };

export type Intent = Command['intent'];

export interface ParseResult {
  normalized: string;
  commands: Command[];
  /** 0..1; below 0.6 the UI should ask or offer the LLM fallback */
  confidence: number;
}

export const INTENT_RISK: Record<Intent, 'none' | 'low' | 'medium' | 'high'> = {
  ADD_TO_BILL: 'low', SET_QTY: 'low', REMOVE_LINE: 'low', DISCOUNT: 'medium', CUSTOM_PRICE: 'medium',
  TOTAL: 'none', COMPLETE_BILL: 'medium', PAY_CASH: 'medium', PAY_UPI: 'medium', PAY_CARD: 'medium',
  PAY_CREDIT: 'high', HOLD_BILL: 'low', RESUME_BILL: 'low', CLEAR_BILL: 'medium', RETURN: 'high',
  STOCK_IN: 'medium', STOCK_ADJUST: 'high', STOCK_CHECK: 'none', STOCK_UPDATE: 'none', ADD_ITEM: 'medium',
  PRICE_CHANGE: 'high', CREDIT_PAYMENT: 'high', CREDIT_BALANCE: 'none', EXPENSE: 'medium', REPORT: 'none',
  TOP_ITEMS: 'none', REORDER: 'none', CONFIRM: 'none', DENY: 'none', UNDO: 'medium', HELP: 'none', UNKNOWN: 'none',
};

/** Words that end a spoken list (checked at the end of a phrase, after normalise()). */
// Hindi voice mode writes English words in Devanagari: डन → "dan", ऐड करो → "aid karo", लिस्ट हो गई → "list ho gaee".
export const LIST_DONE = /(?:^|\s)(done|dan|list done|list dan|list ho gayi|list ho gai|list ho gaee|list ho gayee|list hogayi|list khatam|bas list|likh lo|likh do|likh lijiye|(?:add|aid|ed) kar(?:o| do)|ok list|okay list|oke list)$/;
/** Throw away the waiting list. */
export const LIST_CANCEL = /^(cancel|list cancel|galat|galat hai|mita do|mitao|list hatao|hatao sab|sab hatao|clear list)$/;

const MAX_INPUT = 1500; // a long spoken list in Devanagari; item queries are short

const UNIT_WORDS: Record<string, SpokenUnit> = {
  kg: 'kg', g: 'g', l: 'l', ml: 'ml', pcs: 'pcs',
  darjan: 'dozen', dozen: 'dozen', darjen: 'dozen', dajan: 'dozen',
  peti: 'peti', peti_: 'peti', carton: 'peti', karton: 'peti', pety: 'peti', pet: 'peti',
  bora: 'bora', bori: 'bora', katta: 'bora', kata: 'bora', sack: 'bora', bag: 'bora',
  box: 'box', dabba: 'box', daba: 'box', dibba: 'box', diba: 'box',
  packet: 'packet', paket: 'packet', pkt: 'packet', pack: 'packet', packets: 'packet', paiket: 'packet',
};
const UNIT_SQUASHED = new Map(Object.entries(UNIT_WORDS).map(([k, v]) => [squash(k), v]));
/**
 * Short forms that are units only right after a number: "500 mili doodh" = 500 ml, but on its own
 * मिली ("mili") also means "received", so it must not become a unit anywhere else.
 */
const AFTER_NUMBER_UNITS = new Map<string, SpokenUnit>([['mili', 'ml'], ['mil', 'ml'], ['gm', 'g'], ['gram', 'g']].map(([k, v]) => [squash(k!), v as SpokenUnit]));

const FILLER = new Set(
  [
    'ka', 'ki', 'ke', 'aur', 'and', 'or', 'bhi', 'dena', 'de', 'dijiye', 'dijie', 'do_', 'chahiye', 'chaiye',
    'please', 'plz', 'bhaiya', 'bhai', 'bhaiyya', 'jara', 'zara', 'wala', 'wali', 'vala', 'vali', 'add', 'daalo',
    'dalo', 'dal', 'likho', 'likh', 'bill', 'mein', 'me', 'main', 'mai', 'ek_', 'of', 'the', 'a', 'an', 'some',
    'give', 'me_', 'to', 'aap', 'ap', 'hai', 'he', 'tha', 'karo', 'lo', 'le', 'lena', 'liye', 'sath',
  ].map((w) => squash(w)),
);

function unitOf(tok: string): SpokenUnit | undefined {
  return UNIT_SQUASHED.get(squash(tok));
}

/** Parse "do kilo atta, ek surf, teen maggi" into item phrases. */
export function parseItemPhrases(text: string): ItemPhrase[] {
  const out: ItemPhrase[] = [];
  const segments = text.split(/\s*,\s*|\s+(?:aur|and|or|phir|fir|tatha)\s+/);
  for (const seg of segments) {
    const tokens = seg.split(' ').filter(Boolean);
    let cur: { words: string[]; qty: QtySpec; qtyAfterWords: boolean; hasQty: boolean } | null = null;
    const flush = () => {
      if (cur && cur.words.length) out.push({ query: cur.words.join(' '), qty: cur.qty });
      cur = null;
    };
    let lastWasNumber = false;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]!;
      const num = isNumberWord(t) ? readNumber(tokens, i) : null;
      const wasNumber = lastWasNumber;
      lastWasNumber = !!num;
      if (num) {
        // Amount-based: "100 rs ka tel", "100 ka tel"
        const after = tokens.slice(i + num.length, i + num.length + 2).map(squash);
        const isAmount = after[0] === 'rs' || ((after[0] === 'ka' || after[0] === 'ki' || after[0] === 'ke') && !unitOf(tokens[i + num.length + 1] ?? ''));
        const c = cur as typeof cur;
        if (c && c.hasQty) flush();
        else if (c && c.words.length && !c.hasQty) {
          // "atta do kilo" — number after the item name
        }
        if (!cur) cur = { words: [], qty: {}, qtyAfterWords: false, hasQty: false };
        const cc = cur as NonNullable<typeof cur>;
        if (isAmount) {
          cc.qty = { amountPaise: Math.round(num.milli / 10) };
          i += num.length - 1 + (after[0] === 'rs' ? 1 : 0);
          if (after[0] === 'rs' && ['ka', 'ki', 'ke'].includes(squash(tokens[i + 1] ?? ''))) i++;
          if (after[0] !== 'rs') i++;
        } else {
          cc.qty = { milli: num.milli };
          i += num.length - 1;
        }
        cc.qtyAfterWords = cc.words.length > 0;
        cc.hasQty = true;
        continue;
      }
      const u = unitOf(t) ?? (wasNumber ? AFTER_NUMBER_UNITS.get(squash(t)) : undefined);
      // A unit word right after item words ("parle g", "atta packet") is part of the name.
      if (u && !wasNumber && cur && (cur as NonNullable<typeof cur>).words.length) {
        (cur as NonNullable<typeof cur>).words.push(t);
        continue;
      }
      if (u) {
        if (!cur) cur = { words: [], qty: {}, qtyAfterWords: false, hasQty: false };
        const cc = cur as NonNullable<typeof cur>;
        if (cc.qty.unit && cc.words.length) {
          // "atta kg ... " second unit — treat "packet" after item as part of the name
          if (u === 'packet') cc.words.push(t);
          continue;
        }
        if (u === 'packet' && cc.words.length && !cc.hasQty) {
          cc.words.push('packet');
          continue;
        }
        if (cc.qty.amountPaise === undefined) cc.qty.unit = u;
        if (!cc.hasQty) {
          cc.hasQty = true;
          cc.qty.milli = 1000;
        }
        continue;
      }
      if (FILLER.has(squash(t)) && t !== 'do') continue;
      if (t === 'do' && cur && (cur as NonNullable<typeof cur>).words.length) continue; // "maggi do" handled as number above
      const c2 = cur as typeof cur;
      if (c2 && c2.words.length && c2.hasQty && c2.qtyAfterWords) flush();
      if (!cur) cur = { words: [], qty: {}, qtyAfterWords: false, hasQty: false };
      (cur as NonNullable<typeof cur>).words.push(t);
    }
    flush();
  }
  // "packet" glued to a name marks a packaged product; keep it in the query
  return out.filter((p) => p.query.trim().length > 0);
}

function amountIn(text: string): number | undefined {
  const tokens = text.split(' ');
  for (let i = 0; i < tokens.length; i++) {
    if (isNumberWord(tokens[i]!)) {
      const n = readNumber(tokens, i);
      if (n) return Math.round(n.milli / 10);
    }
  }
  return undefined;
}

function lastAmountIn(text: string): number | undefined {
  const tokens = text.split(' ');
  let found: number | undefined;
  for (let i = 0; i < tokens.length; i++) {
    if (isNumberWord(tokens[i]!)) {
      const n = readNumber(tokens, i);
      if (n) {
        found = Math.round(n.milli / 10);
        i += n.length - 1;
      }
    }
  }
  return found;
}

function stripWords(text: string, words: RegExp): string {
  return text.replace(words, ' ').replace(/\s+/g, ' ').trim();
}

function periodOf(t: string): Period {
  if (/\b(kal|yesterday|kल)\b/.test(t)) return 'yesterday';
  if (/\b(pichhle|pichle|last|pichla|pichhla)\s+(hafte|week|hafta|saptah)\b/.test(t)) return 'last_week';
  if (/\b(is|this)\s+(hafte|week|hafta)\b|\bweekly\b/.test(t)) return 'this_week';
  if (/\b(pichhle|pichle|last|pichla|pichhla)\s+(mahine|month|mahina)\b/.test(t)) return 'last_month';
  if (/\b(is|this)\s+(mahine|month|mahina)\b|\bmonthly\b/.test(t)) return 'this_month';
  if (/\b(saal|year|varsh)\b/.test(t)) return 'fy';
  if (/\b(7|saat)\s+(din|days?)\b/.test(t)) return '7d';
  if (/\b(30|tees)\s+(din|days?)\b|\bmahine bhar\b/.test(t)) return '30d';
  return 'today';
}

const RE = {
  confirm: /^(haan|han|ha|haa|haanji|hanji|ji haan|yes|yeah|ok|okay|thik hai|theek hai|sahi hai|sahi|kar do|karo|confirm|done|bilkul|haan ji)$/,
  deny: /^(nahi|nahin|na|naa|no|nope|cancel|ruko|ruk|mat karo|mat|rehne do|rahne do|stop)$/,
  undo: /\b(galat|undo|galti|ulta karo|pichla hatao|wapas karo|vapas karo)\b/,
  help: /\b(kya bol sakta|kya bolun|kya bolu|help|madad|sahayata|what can i say)\b/,
  complete: /\b(complete|bas itna|bas itnaa|bas|ho gaya|ho gya|hogaya|thats all|that is all|bill banao|bill bana do|bill khatam|finish|checkout|khatam)\b/,
  total: /\b(total|kitna hua|kitne hue|kitna huwa|kitna ho gaya|kul|jod|jodo|what is the total|whats the total)\b/,
  hold: /\b(rok do|roko|rok|hold|baad mein|side mein rakho|ruko bill)\b/,
  resume: /\b(kholo|khol do|resume|wapas lao|vapas lao|open)\b/,
  clear: /\b(bill cancel|cancel bill|clear bill|bill clear|bill hatao|naya bill|new bill|bill mitao|sab hatao)\b/,
  credit: /\b(khaate|khate|khata|khaata|udhaar|udhar|udhari|account|credit|likh lo|likh do)\b/,
  cash: /\bcash\b/,
  upi: /\bupi\b|\bqr\b|\bscan\b|\bonline\b/,
  card: /\b(card|kard)\b/,
  stockCheck: /\b(kitna bacha|kitne bache|kitna hai stock|stock kitna|kitna stock|kitni bachi|how much .* left|how many .* left|bacha hai|bache hai|bachi hai)\b/,
  stockUpdate: /\b(stock update|stock report|stock ki report|stock batao|stock dikhao)\b/,
  reorder: /\b(kya mangwana|kya mangana|kya mangaana|reorder|what to order|order list|kya lana hai|kya khatam)\b/,
  topItems: /\b(sabse zyada|sabse jyada|sabse jada|best sell|top item|top selling|sabse adhik)\b/,
  report: /\b(kitna bika|kitni bikri|bikri|sale|sales|munafa|munaafa|profit|faayda|fayda|kamai|kamaai|hisaab|hisab|galla|kitna kamaya|kitna aaya)\b/,
  expense: /\b(bijli|light bill|electricity|kiraya|kiraaya|rent|salary|tankhwah|tankha|pagaar|chai|chaay|nashta|transport|bhada|bhaada|auto|tempo|repair|marammat|kharcha|kharch|expense)\b/,
  // longer phrases first, so "maal aaya 10 kg cheeni" matches as a whole; Devanagari arrives as aayaa / aaee / aae
  priceWord: /^(rs|rupay|rupaye|rupaya|rupees?|ka|ki|ke|wala|wali|wale|vaala|vaalee|vaale)$/,
  stockIn: /\b(maal aaya|maal aayaa|maal aaye|maal aaee|maal aaya hai|maal aya|stock aaya|stock aayaa|aa gaya|aa gaye|aa gayi|aa gayaa|aa gaee|aa gae|aagaya|aayi|aaya|aaye|aayaa|aaee|aae|aayee|ayi|aya|aye|aai|received|stock in|khareeda|kharida|khareedaa|kharidaa|purchase|bought)\b/,
  adjust: /\b(toot|tut|tute|toote|tuta|toota|phat|fat|phoot|kharab|sad gaye|sad gaya|damage|damaged|broken|chori|chura|stolen|theft|expire|expired|expiry|khud ke liye|ghar ke liye|ghar le gaye|self use|gal gaye)\b/,
  returned: /\b(wapas|vapas|wapis|return|returned|lautaya|lautaye)\b/,
  addItem: /\b(naya item|nayi item|new item|naya saman|naya samaan|naya product|item jodo|item add)\b/,
  remove: /\b(hatao|hata do|hatado|remove|nikalo|nikal do|delete|mat do|cancel)\b/,
  discount: /\b(kam karo|kam kar|kam|discount|off|chhoot|chhut|chhod|chod|less)\b/,
  percent: /\bpercent\b|\bpratishat\b|\btaka\b/,
  customPrice: /\b(lagao|laga do|lagado|at|ke bhav|ke rate|rate)\b/,
  priceChange: /\b(ka karo|ki karo|ke karo|price|daam|dam|rate badlo|bhav badlo|mrp)\b/,
  paidBy: /^(.+?)\s+(?:ne|has|paid)\b.*?\b(diye|diya|di|de gaye|de gaya|de gayi|jama|paid|bhej|bheje|lautaye)\b/,
  balance: /^(.+?)\s+(?:ka|ki|ke|has|owes)?\s*(?:kitna|kitne|how much)\s*(?:baaki|baki|bakaya|udhaar|udhar|owe|due|hai|dena)/,
  setQty: /\b(karo)$/,
};

function cleanName(s: string): string {
  return s
    .replace(/\b(ka|ki|ke|ko|ne|mein|me|main|ji|jee|on|in|the|of|account|khaate|khate|khata|khaata|udhaar|udhar|likh|lo|do|karo|daalo|dalo)\b/g, ' ')
    .replace(/\b(rs|cash|upi)\b/g, ' ')
    .replace(/\d+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** "do chai patti", "2 kg atta aur ek bijli tape": expense words that are really items on a bill. */
function looksLikeItems(t: string): boolean {
  if (/\b(kharcha|kharch|expense|salary|kiraya|rent)\b/.test(t)) return false;
  if (/\bcha+i+\s*(?:pat+(i|ee)|masala+)\b|\bcha+ay\s*pat+(i|ee)\b|\bbijl(i|ee)\s+(ka\s+|ki\s+)?tape\b/.test(t)) return true;
  if (/\b(kg|g|l|ml|pcs|packet|dozen|darjan|peti|box|dabba|bora)\b/.test(t)) return true;
  return !/\brs\b/.test(t) && parseItemPhrases(t).filter((p) => p.qty.milli !== undefined && p.qty.milli < 50_000).length >= 2;
}

function parseOne(t: string): Command[] {
  if (!t) return [];
  if (RE.confirm.test(t)) return [{ intent: 'CONFIRM' }];
  if (RE.deny.test(t)) return [{ intent: 'DENY' }];
  if (RE.help.test(t)) return [{ intent: 'HELP' }];
  if (RE.clear.test(t)) return [{ intent: 'CLEAR_BILL' }];

  // Khata payment received: "verma ji ne 500 diye"
  const paid = RE.paidBy.exec(t);
  if (paid && amountIn(t) !== undefined && !RE.cash.test(paid[1]!)) {
    const name = cleanName(paid[1]!);
    const amt = amountIn(t.slice(paid[1]!.length));
    if (name && amt) return [{ intent: 'CREDIT_PAYMENT', customer: name, amountPaise: amt }];
  }
  const bal = RE.balance.exec(t);
  if (bal && !RE.stockCheck.test(t)) {
    const name = cleanName(bal[1]!);
    if (name) return [{ intent: 'CREDIT_BALANCE', customer: name }];
  }

  if (RE.stockUpdate.test(t)) return [{ intent: 'STOCK_UPDATE' }];
  if (RE.reorder.test(t)) return [{ intent: 'REORDER' }];
  if (RE.topItems.test(t)) return [{ intent: 'TOP_ITEMS', period: /\b(aaj|today)\b/.test(t) ? 'today' : periodOrDefault(t, '30d') }];
  if (RE.stockCheck.test(t)) {
    const item = stripWords(t, /\b(kitna|kitne|kitni|bacha|bache|bachi|hai|hain|stock|how much|how many|left|is|are|of|ka|ki|ke|abhi)\b/g);
    if (item) return [{ intent: 'STOCK_CHECK', item }];
  }

  if (RE.addItem.test(t)) {
    const rest = stripWords(t, RE.addItem);
    const priceM = /(\d+(?:\.\d+)?)\s*rs\b|\brs\s*(\d+(?:\.\d+)?)/.exec(rest);
    const pricePaise = priceM ? Math.round(Number(priceM[1] ?? priceM[2]) * 100) : amountIn(rest);
    const qtyM = /(\d+)\s*(pcs|kg|l|peti|box)\b/.exec(rest);
    const name = rest
      .replace(/(\d+(?:\.\d+)?)\s*(rs|pcs|kg|l|peti|box|g|ml)?\b/g, ' ')
      .replace(/\b(rs|ka|ki|ke|price|daam|wala|wali|stock)\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (name)
      return [
        {
          intent: 'ADD_ITEM',
          name,
          ...(pricePaise !== undefined ? { pricePaise } : {}),
          ...(qtyM ? { qty: { milli: Number(qtyM[1]) * 1000, unit: UNIT_WORDS[qtyM[2]!] } } : {}),
        },
      ];
  }

  if (RE.expense.test(t) && amountIn(t) !== undefined && !RE.report.test(t) && !looksLikeItems(t)) {
    const category: ExpenseCategory = /bijli|light bill|electricity/.test(t)
      ? 'electricity'
      : /kiraya|kiraaya|rent/.test(t)
        ? 'rent'
        : /salary|tankhwah|tankha|pagaar/.test(t)
          ? 'salary'
          : /chai|chaay|nashta/.test(t)
            ? 'tea_snacks'
            : /transport|bhada|bhaada|auto|tempo/.test(t)
              ? 'transport'
              : /repair|marammat/.test(t)
                ? 'repair'
                : 'other';
    return [{ intent: 'EXPENSE', category, amountPaise: lastAmountIn(t)!, note: t.slice(0, 120) }];
  }

  // "kitna aaya" asks about takings; "aaya" alone is goods arriving
  if (RE.report.test(t) && (!RE.stockIn.test(t) || /\bkitna (aaya|aayaa)\b/.test(t))) {
    const metric = /munafa|munaafa|profit|faayda|fayda|kamai|kamaai|kamaya/.test(t) ? 'profit' : 'sales';
    return [{ intent: 'REPORT', period: periodOf(t), metric }];
  }

  if (RE.adjust.test(t)) {
    const reason: AdjustReason = /chori|chura|stolen|theft/.test(t)
      ? 'theft'
      : /expire|expired|expiry/.test(t)
        ? 'expiry'
        : /khud|ghar|self use/.test(t)
          ? 'self_use'
          : 'damage';
    const items = parseItemPhrases(stripWords(t, RE.adjust).replace(/\b(gaye|gaya|gayi|gai|ho|hai|hain|ke liye|le)\b/g, ' ').trim());
    if (items.length) return [{ intent: 'STOCK_ADJUST', items, reason }];
  }

  if (RE.stockIn.test(t)) {
    const m = RE.stockIn.exec(t)!;
    const before = t.slice(0, m.index).trim();
    const after = t.slice(m.index + m[0].length).trim();
    let items = parseItemPhrases(before);
    let costText = after;
    if (!items.length && after) {
      // "maal aaya 10 kg cheeni 40 rs kg": the items come after the word, then (optionally) the price.
      // The price is the last number followed by a price word ("40 rs", "300 ki peti", "12 wali").
      const toks = after.split(' ');
      let cut = toks.length;
      for (let i = toks.length - 1; i >= 0; i--) {
        if (!isNumberWord(toks[i]!) || (i > 0 && isNumberWord(toks[i - 1]!))) continue;
        const n = readNumber(toks, i);
        if (n && RE.priceWord.test(toks[i + n.length] ?? '')) {
          cut = i;
          break;
        }
      }
      items = parseItemPhrases(toks.slice(0, cut).join(' '));
      costText = toks.slice(cut).join(' ');
    }
    let unitCost: { pricePaise: number; unit?: SpokenUnit } | undefined;
    if (costText) {
      const after = costText;
      const toks = after.split(' ');
      const idx = toks.findIndex((x) => isNumberWord(x));
      if (idx >= 0) {
        const n = readNumber(toks, idx);
        if (n) {
          const rest = toks.slice(idx + n.length).map((x) => unitOf(x)).find(Boolean);
          unitCost = { pricePaise: Math.round(n.milli / 10), ...(rest ? { unit: rest } : {}) };
        }
      }
    }
    if (items.length) return [{ intent: 'STOCK_IN', items, ...(unitCost ? { unitCost } : {}) }];
  }

  if (RE.returned.test(t) && !RE.undo.test(t.replace(RE.returned, ''))) {
    const rest = stripWords(t, RE.returned).replace(/\b(kiya|kiye|kar|liya|liye|aaya|aaye|hai)\b/g, ' ');
    const items = parseItemPhrases(rest);
    if (items.length) return [{ intent: 'RETURN', items }];
  }
  if (RE.undo.test(t)) return [{ intent: 'UNDO' }];

  // Payment modes and credit
  if (RE.credit.test(t)) {
    const name = cleanName(t);
    return [{ intent: 'PAY_CREDIT', ...(name ? { customer: name } : {}) }];
  }
  if (RE.upi.test(t) && t.split(' ').length <= 5) return [{ intent: 'PAY_UPI' }];
  if (RE.card.test(t) && t.split(' ').length <= 4) return [{ intent: 'PAY_CARD' }];
  if (RE.cash.test(t) || /^\d+\s*(rs)?\s*(diye|diya|de diye|mile|liye)$/.test(t)) {
    const amt = amountIn(t);
    return [{ intent: 'PAY_CASH', ...(amt ? { tenderedPaise: amt } : {}) }];
  }

  if (RE.hold.test(t) && /\bbill\b|^rok|^hold/.test(t)) {
    const label = cleanName(stripWords(t, RE.hold).replace(/\b(bill|wala|wali)\b/g, ' '));
    return [{ intent: 'HOLD_BILL', ...(label ? { label } : {}) }];
  }
  if (RE.resume.test(t) && /\bbill\b/.test(t)) {
    const label = cleanName(stripWords(t, RE.resume).replace(/\b(bill|wala|wali|pichhla|pichla|last)\b/g, ' '));
    return [{ intent: 'RESUME_BILL', ...(label ? { label } : {}) }];
  }

  if (RE.total.test(t) && t.split(' ').length <= 5) return [{ intent: 'TOTAL' }];

  if (RE.discount.test(t) && amountIn(t) !== undefined) {
    const amt = amountIn(t)!;
    if (RE.percent.test(t)) return [{ intent: 'DISCOUNT', percentBp: amt }]; // amt is in "paise" of the number = number*100 = basis points
    return [{ intent: 'DISCOUNT', amountPaise: amt }];
  }
  if (RE.percent.test(t) && amountIn(t) !== undefined && t.split(' ').length <= 4)
    return [{ intent: 'DISCOUNT', percentBp: amountIn(t)! }];

  if (RE.remove.test(t)) {
    const item = stripWords(t, RE.remove).replace(/\b(ko|wala|wali)\b/g, ' ').trim();
    if (item) return [{ intent: 'REMOVE_LINE', item }];
  }

  // "doodh 68 ka kar do" → price change; "chawal 58 lagao" → custom price for this bill
  const priceM = /^(.+?)\s+(\d+(?:\.\d+)?)\s*(rs\s*)?(ka|ki|ke)\s+karo$/.exec(t) ?? /^(.+?)\s+(?:ka|ki|ke)?\s*(?:price|daam|dam|rate|mrp)\s+(\d+(?:\.\d+)?)\s*(rs)?\s*(karo)?$/.exec(t);
  if (priceM) {
    const item = cleanName(priceM[1]!);
    if (item) return [{ intent: 'PRICE_CHANGE', item, pricePaise: Math.round(Number(priceM[2]) * 100) }];
  }
  const customM = /^(.+?)\s+(\d+(?:\.\d+)?)\s*(rs\s*)?(lagao|laga do|lagado|ke bhav|ke rate|rate)$/.exec(t) ?? /^(.+?)\s+at\s+(\d+(?:\.\d+)?)\s*(rs)?$/.exec(t);
  if (customM) {
    const item = cleanName(customM[1]!);
    if (item) return [{ intent: 'CUSTOM_PRICE', item, pricePaise: Math.round(Number(customM[2]) * 100) }];
  }

  // "maggi teen kar do" / "make maggi 3"
  if (RE.setQty.test(t) || /^make\s/.test(t)) {
    const body = t.replace(/\s*karo$/, '').replace(/^make\s+/, '');
    const items = parseItemPhrases(body);
    if (items.length === 1 && items[0]!.qty.milli !== undefined) return [{ intent: 'SET_QTY', item: items[0]!.query, qty: items[0]!.qty }];
  }

  const items = parseItemPhrases(t.replace(/^(add|jodo|daalo|dalo)\s+/, ''));
  if (items.length) return [{ intent: 'ADD_TO_BILL', items }];
  return [{ intent: 'UNKNOWN' }];
}

function periodOrDefault(t: string, d: Period): Period {
  const p = periodOf(t);
  return p === 'today' ? d : p;
}

export function parseCommand(raw: string): ParseResult {
  const normalized = normalise(String(raw ?? '').slice(0, MAX_INPUT));
  let t = normalized.replace(/\s*,\s*$/, '').trim();
  const commands: Command[] = [];

  // Trailing "... complete karo" / "... bas itna" after items
  const tail = /(?:^|\s)(complete(?:\s+karo)?|bas itna|bill banao|bill bana do|ho gaya)$/.exec(t);
  let completeAfter = false;
  if (tail && tail.index > 0) {
    completeAfter = true;
    t = t.slice(0, tail.index).replace(/\s*,\s*$/, '').trim();
  } else if (tail && tail.index === 0) {
    return { normalized, commands: [{ intent: 'COMPLETE_BILL' }], confidence: 0.95 };
  }
  if (RE.complete.test(t) && t.split(' ').length <= 3) return { normalized, commands: [{ intent: 'COMPLETE_BILL' }], confidence: 0.9 };

  const parsed = parseOne(t);
  if (completeAfter && parsed.every((c) => c.intent === 'UNKNOWN') && t.split(' ').length <= 2) {
    return { normalized, commands: [{ intent: 'COMPLETE_BILL' }], confidence: 0.9 };
  }
  commands.push(...parsed);
  if (completeAfter) commands.push({ intent: 'COMPLETE_BILL' });

  let confidence = 0.9;
  if (commands.some((c) => c.intent === 'UNKNOWN')) confidence = 0.1;
  else if (commands.some((c) => c.intent === 'ADD_TO_BILL' && c.items.some((i) => i.query.split(' ').length > 4))) confidence = 0.5;
  return { normalized, commands, confidence };
}
