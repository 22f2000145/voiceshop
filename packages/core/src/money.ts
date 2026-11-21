// All money is integer paise. All quantities are integer milli-units.
// Never use floating point for stored values.

export const MAX_PRICE_PAISE = 100_000_000; // ₹10,00,000 per unit
export const MAX_QTY_MILLI = 10_000_000; // 10,000 units per line
export const MAX_BILL_PAISE = 1_000_000_000; // ₹1 crore hard ceiling per bill

export function assertSafeInt(n: number, label = 'value'): void {
  if (!Number.isSafeInteger(n)) throw new RangeError(`${label} must be a safe integer`);
}

/** round(a * b / d) using half-up rounding for non-negative a*b, half-away-from-zero otherwise. */
export function mulDivRound(a: number, b: number, d: number): number {
  assertSafeInt(a, 'a');
  assertSafeInt(b, 'b');
  assertSafeInt(d, 'd');
  if (d === 0) throw new RangeError('division by zero');
  const p = BigInt(a) * BigInt(b);
  const D = BigInt(d);
  const neg = (p < 0n) !== (D < 0n);
  const ap = p < 0n ? -p : p;
  const aD = D < 0n ? -D : D;
  const q = (ap * 2n + aD) / (aD * 2n);
  const r = Number(neg ? -q : q);
  assertSafeInt(r, 'result');
  return r;
}

/** Price of qty_milli units at unit_price_paise per whole unit. */
export function lineGross(qtyMilli: number, unitPricePaise: number): number {
  return mulDivRound(qtyMilli, unitPricePaise, 1000);
}

/** Round to nearest rupee; returns the adjustment in paise (-50..49). */
export function roundOffToRupee(totalPaise: number): number {
  const rem = ((totalPaise % 100) + 100) % 100;
  return rem >= 50 ? 100 - rem : -rem;
}

/** Split `amount` across `weights` proportionally; parts sum exactly to amount (largest remainder). */
export function allocate(amount: number, weights: number[]): number[] {
  assertSafeInt(amount, 'amount');
  const total = weights.reduce((s, w) => s + w, 0);
  if (weights.length === 0) return [];
  if (total <= 0) {
    const out = weights.map(() => 0);
    out[0] = amount;
    return out;
  }
  const raw = weights.map((w) => {
    const num = BigInt(amount) * BigInt(w);
    const q = num / BigInt(total);
    const rem = num - q * BigInt(total);
    return { q: Number(q), rem: Number(rem) };
  });
  let left = amount - raw.reduce((s, r) => s + r.q, 0);
  const order = raw.map((r, i) => ({ i, rem: r.rem })).sort((x, y) => y.rem - x.rem || x.i - y.i);
  const out = raw.map((r) => r.q);
  for (let k = 0; left > 0; k = (k + 1) % order.length, left--) out[order[k]!.i]! += 1;
  return out;
}

const inr = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 });

export function formatPaise(paise: number): string {
  const sign = paise < 0 ? '-' : '';
  const abs = Math.abs(paise);
  const rupees = Math.floor(abs / 100);
  const p = abs % 100;
  return `${sign}₹${inr.format(rupees)}${p ? '.' + String(p).padStart(2, '0') : ''}`;
}

/** Parse a rupee string like "12.50" into paise without floating point. */
export function rupeesToPaise(input: string | number): number {
  const s = String(input).trim();
  const m = /^(-)?(\d{1,10})(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) throw new RangeError('invalid rupee amount');
  const paise = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0') || 0);
  return m[1] ? -paise : paise;
}

export function formatQty(qtyMilli: number, unit: 'pcs' | 'kg' | 'l'): string {
  if (unit === 'pcs') return `${qtyMilli / 1000} pc`;
  if (unit === 'kg') return qtyMilli < 1000 ? `${qtyMilli} g` : `${qtyMilli / 1000} kg`;
  return qtyMilli < 1000 ? `${qtyMilli} ml` : `${qtyMilli / 1000} L`;
}
