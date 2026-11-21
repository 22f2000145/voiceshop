const IST_OFFSET_MS = 330 * 60 * 1000;

/** Financial year label for an instant, in Indian time: 1 Apr 2026 – 31 Mar 2027 → '26-27'. */
export function financialYear(at: Date): string {
  const ist = new Date(at.getTime() + IST_OFFSET_MS);
  const y = ist.getUTCFullYear();
  const start = ist.getUTCMonth() >= 3 ? y : y - 1;
  const a = String(start % 100).padStart(2, '0');
  const b = String((start + 1) % 100).padStart(2, '0');
  return `${a}-${b}`;
}

/** A1/26-27/000123 — at most 16 characters, as GST rules require. */
export function invoiceNumber(seriesCode: string, fy: string, n: number, creditNote = false): string {
  if (!/^[A-Z][A-Z0-9]$/.test(seriesCode)) throw new RangeError('bad series code');
  if (!Number.isSafeInteger(n) || n < 1 || n > 999_999) throw new RangeError('series exhausted');
  const s = `${seriesCode}${creditNote ? 'C' : ''}/${fy}/${String(n).padStart(6, '0')}`;
  if (s.length > 16) throw new RangeError('invoice number too long');
  return s;
}

/** Start of the IST day containing `at`, as a UTC Date. */
export function istDayStart(at: Date): Date {
  const ist = new Date(at.getTime() + IST_OFFSET_MS);
  ist.setUTCHours(0, 0, 0, 0);
  return new Date(ist.getTime() - IST_OFFSET_MS);
}
