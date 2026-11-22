// The bill being built. Lives in localStorage (names and quantities only, no tokens) so it survives a reload.
import type { Item } from '../../types';

export interface Line { item_id: string; name: string; unit: Item['unit']; price_paise: number; list_price_paise: number; qty_milli: number }
export interface Draft { lines: Line[]; discount_paise: number; customer_id: string | null; label?: string }

export const empty = (): Draft => ({ lines: [], discount_paise: 0, customer_id: null });
export const load = <T,>(k: string, d: T): T => {
  try {
    const v = localStorage.getItem(k);
    return v ? (JSON.parse(v) as T) : d;
  } catch {
    return d;
  }
};
export const save = (k: string, v: unknown) => {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch {
    /* storage blocked */
  }
};
