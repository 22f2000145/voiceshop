import { allocate, lineGross, roundOffToRupee, MAX_BILL_PAISE } from './money';

export interface BillLineInput {
  qty_milli: number;
  unit_price_paise: number;
  line_discount_paise?: number;
}

export interface ComputedLine {
  qty_milli: number;
  unit_price_paise: number;
  gross_paise: number;
  line_discount_paise: number;
  /** gross − line discount */
  line_total_paise: number;
  /** this line's share of the bill-level discount (for returns) */
  bill_discount_share_paise: number;
  /** what the customer actually paid for this line */
  net_paise: number;
}

export interface ComputedBill {
  lines: ComputedLine[];
  subtotal_paise: number;
  discount_paise: number;
  round_off_paise: number;
  total_paise: number;
}

export class BillError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The single source of truth for bill totals. Runs identically in the browser and the server;
 * the server never trusts client totals and recomputes with this function.
 *
 * Prices are tax-inclusive (normal for Indian retail). GST extraction is a P2 feature.
 * total = subtotal − bill discount + round_off; subtotal = Σ line_total.
 */
export function computeBill(
  lines: BillLineInput[],
  billDiscountPaise = 0,
  opts: { roundOff?: boolean } = {},
): ComputedBill {
  if (!Number.isSafeInteger(billDiscountPaise) || billDiscountPaise < 0)
    throw new BillError('BAD_DISCOUNT', 'Discount must be a non-negative amount.');
  const pre = lines.map((l) => {
    const gross = lineGross(l.qty_milli, l.unit_price_paise);
    const ld = l.line_discount_paise ?? 0;
    if (!Number.isSafeInteger(ld) || ld < 0) throw new BillError('BAD_DISCOUNT', 'Line discount must be non-negative.');
    if (ld > gross) throw new BillError('DISCOUNT_TOO_LARGE', 'Line discount is more than the line amount.');
    return { ...l, gross, ld, total: gross - ld };
  });
  const subtotal = pre.reduce((s, l) => s + l.total, 0);
  if (billDiscountPaise > subtotal) throw new BillError('DISCOUNT_TOO_LARGE', 'Discount is more than the bill amount.');
  const shares = allocate(billDiscountPaise, pre.map((l) => l.total));
  const afterDiscount = subtotal - billDiscountPaise;
  const roundOff = opts.roundOff ? roundOffToRupee(afterDiscount) : 0;
  const total = afterDiscount + roundOff;
  if (total > MAX_BILL_PAISE) throw new BillError('BILL_TOO_LARGE', 'Bill amount is above the allowed maximum.');
  return {
    lines: pre.map((l, i) => ({
      qty_milli: l.qty_milli,
      unit_price_paise: l.unit_price_paise,
      gross_paise: l.gross,
      line_discount_paise: l.ld,
      line_total_paise: l.total,
      bill_discount_share_paise: shares[i]!,
      net_paise: l.total - shares[i]!,
    })),
    subtotal_paise: subtotal,
    discount_paise: billDiscountPaise,
    round_off_paise: roundOff,
    total_paise: total,
  };
}

/** Refund for returning `qtyMilli` of a sold line, proportional to what was paid for it. */
export function refundForReturn(
  line: { qty_milli: number; net_paise: number },
  qtyMilli: number,
): number {
  if (qtyMilli <= 0 || qtyMilli > line.qty_milli) throw new BillError('BAD_RETURN_QTY', 'Return quantity is not valid.');
  return Math.floor((line.net_paise * qtyMilli) / line.qty_milli);
}

/** Change due for a cash payment. */
export function changeDue(totalPaise: number, tenderedPaise: number): number {
  return Math.max(0, tenderedPaise - totalPaise);
}

/** Weighted average cost per base unit after a purchase. */
export function weightedAvgCost(
  oldQtyMilli: number,
  oldCostPaise: number | null,
  newQtyMilli: number,
  newCostPaise: number,
): number {
  if (oldQtyMilli <= 0 || oldCostPaise == null) return newCostPaise;
  const num = BigInt(oldQtyMilli) * BigInt(oldCostPaise) + BigInt(newQtyMilli) * BigInt(newCostPaise);
  const den = BigInt(oldQtyMilli + newQtyMilli);
  return Number((num * 2n + den) / (den * 2n));
}
