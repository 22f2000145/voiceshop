import { formatPaise } from '@voiceshop/core';

/**
 * WhatsApp click-to-send: the server writes the message, the shopkeeper's phone opens the chat with it typed in
 * and they press Send. No WhatsApp Business API, no per-message cost, no Meta approval.
 * The builders are pure so the Android app (and a future Cloud API adapter) can reuse the same text.
 */

const rs = formatPaise;
const MAX_LINES = 25; // a receipt longer than this is cut, with a "+N aur" line

export function waLink(phone: string | null, text: string): string {
  const to = phone ? phone.replace(/\D/g, '') : '';
  return `https://wa.me/${to}?text=${encodeURIComponent(text)}`;
}

export function qtyText(milli: number, unit: string): string {
  const n = (x: number) => String(Number(x.toFixed(3)));
  if (unit === 'pcs') return n(milli / 1000);
  if (unit === 'kg') return milli < 1000 ? `${milli} g` : `${n(milli / 1000)} kg`;
  return milli < 1000 ? `${milli} ml` : `${n(milli / 1000)} L`;
}

export function dateText(d: Date): string {
  return d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

const MODE: Record<string, string> = { cash: 'Cash', upi: 'UPI', card: 'Card', credit: 'Udhaar' };

export interface ReceiptInput {
  shopName: string;
  footer: string | null;
  customerName: string | null;
  invoiceNo: string;
  doc: 'cash_memo' | 'credit_note' | string;
  status: string;
  completedAt: Date;
  lines: Array<{ item_name: string; qty_milli: number; unit: string; line_total_paise: number }>;
  discountPaise: number;
  roundOffPaise: number;
  totalPaise: number;
  payments: Array<{ mode: string; amount_paise: number; direction: string; status: string }>;
  balancePaise: number | null;
}

export function receiptText(r: ReceiptInput): string {
  const credit = r.doc === 'credit_note';
  const out: string[] = [`*${r.shopName}*`];
  if (r.customerName) out.push(`${r.customerName} ji, dhanyavaad!`);
  out.push(`${credit ? 'Wapsi (credit note)' : 'Bill'} ${r.invoiceNo} · ${dateText(r.completedAt)}`);
  if (r.status === 'void') out.push('*Yeh bill radd (cancel) ho chuka hai.*');
  out.push('');
  const shown = r.lines.slice(0, MAX_LINES);
  for (const l of shown) out.push(`${l.item_name} × ${qtyText(Math.abs(l.qty_milli), l.unit)} = ${rs(Math.abs(l.line_total_paise))}`);
  if (r.lines.length > shown.length) out.push(`+${r.lines.length - shown.length} aur saamaan`);
  out.push('');
  if (r.discountPaise) out.push(`Discount: −${rs(r.discountPaise)}`);
  if (r.roundOffPaise) out.push(`Round off: ${rs(r.roundOffPaise)}`);
  out.push(`*${credit ? 'Wapas' : 'Total'}: ${rs(Math.abs(r.totalPaise))}*`);
  const paid = r.payments.filter((p) => p.status !== 'failed');
  if (paid.length) out.push(paid.map((p) => `${MODE[p.mode] ?? p.mode} ${rs(p.amount_paise)}`).join(' + '));
  if (r.balancePaise !== null && r.balancePaise > 0) out.push(`Aapka kul udhaar: ${rs(r.balancePaise)}`);
  if (r.footer) out.push('', r.footer);
  return out.join('\n');
}

export function reminderText(p: { shopName: string; customerName: string; balancePaise: number; upiVpa: string | null; shopPhone: string | null }): string {
  const out = [`*${p.shopName}*`, `Namaste ${p.customerName} ji,`, `Aapka baaki: *${rs(p.balancePaise)}*`];
  if (p.upiVpa) out.push(`UPI se bhej sakte hain: ${p.upiVpa}`);
  out.push('Suvidha ho to jama kar dijiye. Dhanyavaad!');
  if (p.shopPhone) out.push(`Sawaal ho to call karein: ${p.shopPhone}`);
  return out.join('\n');
}

export function paymentText(p: { shopName: string; customerName: string; amountPaise: number; mode: string; at: Date; balancePaise: number }): string {
  const out = [`*${p.shopName}*`, `${p.customerName} ji, aapke ${rs(p.amountPaise)} (${MODE[p.mode] ?? p.mode}) mil gaye. Dhanyavaad!`, dateText(p.at)];
  if (p.balancePaise > 0) out.push(`Baaki: ${rs(p.balancePaise)}`);
  else if (p.balancePaise < 0) out.push(`Aapka ${rs(-p.balancePaise)} jama (advance) hai.`);
  else out.push('Ab koi baaki nahi hai.');
  return out.join('\n');
}

export interface DailySummary {
  shopName: string;
  day: Date;
  bills: number;
  netSalesPaise: number;
  returnsPaise: number;
  byMode: Record<string, number>;
  udhaarGivenPaise: number;
  udhaarCollectedPaise: number;
  expensesPaise: number;
  outstandingPaise: number;
  voids: number;
  lowStock: number;
  topItems: Array<{ name: string; sales_paise: number }>;
}

export function dailySummaryText(s: DailySummary): string {
  const day = s.day.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: '2-digit', month: 'short' });
  const out = [`*${s.shopName}: aaj ka hisaab* (${day})`, '', `Bikri: *${rs(s.netSalesPaise)}* (${s.bills} bill)`];
  const modes = (['cash', 'upi', 'card', 'credit'] as const).filter((m) => s.byMode[m]).map((m) => `${MODE[m]} ${rs(s.byMode[m]!)}`);
  if (modes.length) out.push(modes.join(' · '));
  if (s.returnsPaise) out.push(`Wapsi: ${rs(s.returnsPaise)}`);
  out.push(`Udhaar diya: ${rs(s.udhaarGivenPaise)} · Udhaar mila: ${rs(s.udhaarCollectedPaise)}`);
  if (s.expensesPaise) out.push(`Kharcha: ${rs(s.expensesPaise)}`);
  out.push(`Kul baaki udhaar: ${rs(s.outstandingPaise)}`);
  if (s.topItems.length) out.push('', 'Sabse zyada bika:', ...s.topItems.map((t, i) => `${i + 1}. ${t.name} ${rs(t.sales_paise)}`));
  const alerts: string[] = [];
  if (s.voids) alerts.push(`${s.voids} bill radd hue`);
  if (s.lowStock) alerts.push(`${s.lowStock} item ka stock kam hai`);
  if (alerts.length) out.push('', `⚠ ${alerts.join(' · ')}`);
  return out.join('\n');
}
