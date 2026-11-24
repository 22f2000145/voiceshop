import type { QtySpec } from './parser';
import { MAX_QTY_MILLI } from './money';

export interface ResolvableItem {
  unit: 'pcs' | 'kg' | 'l';
  price_paise: number;
  allow_loose_pcs?: boolean;
  /** extra units for this item: peti = 24000 milli, bora = 25000 milli */
  units?: Array<{ name: string; factor_milli: number }>;
}

export type QtyResult = { ok: true; qty_milli: number; note?: string } | { ok: false; code: string; message: string };

const DEFAULT_BORA_MILLI = 25_000; // 25 kg for loose items

/** Convert a spoken quantity into base milli-units for a specific item. */
export function resolveQty(qty: QtySpec, item: ResolvableItem): QtyResult {
  let milli: number;
  if (qty.amountPaise !== undefined) {
    if (item.price_paise <= 0) return { ok: false, code: 'NO_PRICE', message: 'Item has no price set.' };
    milli = Math.round((qty.amountPaise * 1000) / item.price_paise);
    if (item.unit === 'pcs' && !item.allow_loose_pcs) {
      milli = Math.floor(milli / 1000) * 1000;
      if (milli === 0) return { ok: false, code: 'AMOUNT_TOO_SMALL', message: 'Amount is less than one piece.' };
      return check({ ok: true, qty_milli: milli, note: 'rounded_down_to_piece' }, item);
    }
    return check({ ok: true, qty_milli: milli }, item);
  }
  const n = qty.milli ?? 1000; // value in thousandths of the spoken unit
  const pack = (name: string) => item.units?.find((u) => u.name.toLowerCase() === name)?.factor_milli;
  switch (qty.unit) {
    case undefined:
    case 'pcs':
      if (qty.unit === 'pcs' && item.unit !== 'pcs') return mismatch();
      milli = n;
      break;
    case 'packet':
      milli = item.unit === 'pcs' ? n : (pack('packet') ? (n * pack('packet')!) / 1000 : NaN);
      if (Number.isNaN(milli)) return { ok: false, code: 'NEED_PACK_SIZE', message: 'Packet size is not set for this item.' };
      break;
    case 'kg':
    case 'l':
      if (qty.unit === item.unit) milli = n;
      else {
        // oil and milk are sold by kg and by litre: 1 kg = the item's own "kg" size in litres (and the reverse)
        const f = item.unit === 'pcs' ? undefined : pack(qty.unit);
        if (!f) return mismatch();
        milli = Math.round((n * f) / 1000);
      }
      break;
    case 'g':
    case 'ml':
      {
        const big = qty.unit === 'g' ? 'kg' : 'l';
        const f = big === item.unit ? 1000 : item.unit === 'pcs' ? undefined : pack(big);
        if (!f) return mismatch();
        milli = Math.round((n * f) / 1_000_000);
      }
      break;
    case 'dozen':
      milli = n * 12;
      break;
    case 'peti':
    case 'box': {
      const f = pack(qty.unit) ?? pack(qty.unit === 'peti' ? 'carton' : 'dabba');
      if (!f) return { ok: false, code: 'NEED_PACK_SIZE', message: `How many in one ${qty.unit}?` };
      milli = Math.round((n * f) / 1000);
      break;
    }
    case 'bora': {
      const f = pack('bora') ?? (item.unit === 'kg' ? DEFAULT_BORA_MILLI : undefined);
      if (!f) return { ok: false, code: 'NEED_PACK_SIZE', message: 'How much in one bora?' };
      milli = Math.round((n * f) / 1000);
      break;
    }
  }
  return check({ ok: true, qty_milli: milli }, item);
}

function mismatch(): QtyResult {
  return { ok: false, code: 'UNIT_MISMATCH', message: 'That unit does not fit this item.' };
}

function check(r: QtyResult, item: ResolvableItem): QtyResult {
  if (!r.ok) return r;
  if (!Number.isSafeInteger(r.qty_milli) || r.qty_milli <= 0) return { ok: false, code: 'BAD_QTY', message: 'Quantity must be more than zero.' };
  if (r.qty_milli > MAX_QTY_MILLI) return { ok: false, code: 'QTY_TOO_LARGE', message: 'Quantity is too large.' };
  if (item.unit === 'pcs' && !item.allow_loose_pcs && r.qty_milli % 1000 !== 0)
    return { ok: false, code: 'WHOLE_PIECES', message: 'This item is sold in whole pieces.' };
  return r;
}

/** Sanity limits from the confirmation policy (spec 5.6): always ask above these. */
export function needsSanityConfirm(opts: { qty_milli?: number; billPaise?: number; oldPrice?: number; newPrice?: number }): boolean {
  if (opts.qty_milli !== undefined && opts.qty_milli > 1_000_000) return true;
  if (opts.billPaise !== undefined && opts.billPaise > 5_000_000) return true;
  if (opts.oldPrice && opts.newPrice !== undefined && Math.abs(opts.newPrice - opts.oldPrice) * 2 > opts.oldPrice) return true;
  return false;
}

/**
 * "500 doodh" with no unit on a loose (kg / litre) item almost always means 500 ml / 500 g, not 500 L.
 * Billing should ask instead of silently adding 500 L.
 */
export function unitLooksMissing(qty: QtySpec, item: { unit: string }): boolean {
  return qty.unit === undefined && qty.amountPaise === undefined && (item.unit === 'kg' || item.unit === 'l') && (qty.milli ?? 0) >= 50_000;
}

/** "300 ki peti" → cost per base unit (per piece / per kg / per litre) in paise. */
export function costPerBaseUnit(pricePaise: number, unit: QtySpec['unit'], item: ResolvableItem): QtyResult & { cost_paise?: number } {
  const one = resolveQty({ milli: 1000, ...(unit ? { unit } : {}) }, { ...item, allow_loose_pcs: true });
  if (!one.ok) return one;
  return { ok: true, qty_milli: one.qty_milli, cost_paise: Math.round((pricePaise * 1000) / one.qty_milli) };
}
