// Shared validation schemas. Strict objects: unknown fields are rejected (mass-assignment protection).
import { z } from 'zod';
import { MAX_BILL_PAISE, MAX_PRICE_PAISE, MAX_QTY_MILLI } from './money';
import { PERMISSIONS } from './permissions';
import { SHOP_TYPES } from './starter';

// No control characters, no angle brackets (we encode on output too; this is defence in depth).
const SAFE_TEXT = /^[^\u0000-\u001f\u007f-\u009f<>]*$/u;

export const text = (min: number, max: number) =>
  z
    .string()
    .transform((s) => s.normalize('NFC').trim().replace(/\s+/g, ' '))
    .pipe(z.string().min(min).max(max).regex(SAFE_TEXT, 'contains characters that are not allowed'));

export const optText = (max: number) => text(0, max).optional().nullable();

export const uuid = z.uuid();
export const paise = z.number().int().min(0).max(MAX_BILL_PAISE);
export const positivePaise = z.number().int().min(1).max(MAX_BILL_PAISE);
export const pricePaise = z.number().int().min(0).max(MAX_PRICE_PAISE);
export const qtyMilli = z.number().int().min(1).max(MAX_QTY_MILLI);

/** Indian mobile number → E.164 */
export const phone = z
  .string()
  .max(20)
  .transform((s) => s.replace(/[\s()-]/g, ''))
  .transform((s) => (s.startsWith('+91') ? s.slice(3) : s.startsWith('0091') ? s.slice(4) : s.length === 12 && s.startsWith('91') ? s.slice(2) : s.startsWith('0') ? s.slice(1) : s))
  .pipe(z.string().regex(/^[6-9]\d{9}$/, 'enter a 10-digit Indian mobile number'))
  .transform((s) => `+91${s}`);

export const pin = z.string().regex(/^\d{4,6}$/, 'PIN must be 4 to 6 digits');
export const otpCode = z.string().regex(/^\d{6}$/);
export const upiVpa = z.string().trim().max(60).regex(/^[A-Za-z0-9._-]{2,}@[A-Za-z0-9.-]{2,}$/, 'not a valid UPI ID');
export const gstin = z.string().trim().toUpperCase().regex(/^[0-9]{2}[A-Z0-9]{13}$/, 'not a valid GSTIN');

export const unitKind = z.enum(['pcs', 'kg', 'l']);
export const payMode = z.enum(['cash', 'upi', 'card', 'credit']);
export const role = z.enum(['owner', 'manager', 'staff']);
export const adjustReason = z.enum(['damage', 'expiry', 'theft', 'self_use', 'count_adjust']);
export const expenseCategory = z.enum(['rent', 'electricity', 'salary', 'transport', 'tea_snacks', 'repair', 'other']);

// ---------- Auth ----------
export const OtpRequest = z.strictObject({ phone });
export const OtpVerify = z.strictObject({ phone, code: otpCode, device_label: optText(40), is_owner: z.boolean().optional() });
/** Reject trivially guessable PINs: all same digit, or straight runs like 1234 / 9876. */
export function isWeakPin(p: string): boolean {
  if (/^(\d)\1+$/.test(p)) return true;
  const d = [...p].map(Number);
  const up = d.every((x, i) => i === 0 || x === (d[i - 1]! + 1) % 10);
  const down = d.every((x, i) => i === 0 || x === (d[i - 1]! + 9) % 10);
  return up || down || ['1212', '2580', '0852', '123123', '121212', '112233'].includes(p);
}
export const PinSet = z.strictObject({
  pin: pin.refine((p) => !isWeakPin(p), 'PIN is too easy to guess'),
  current_pin: pin.optional(),
});
export const PinVerify = z.strictObject({ pin });
export const Approve = z.strictObject({ pin });
export const DeviceAction = z.strictObject({ pin });
export const RefreshBody = z.strictObject({ shop_id: uuid.optional().nullable() });
export const PaymentConfirm = z.strictObject({ status: z.enum(['confirmed', 'failed']), upi_ref: z.string().regex(/^[A-Za-z0-9]{6,35}$/).optional() });

// ---------- Shop ----------
export const ShopSettings = z.strictObject({
  language: z.enum(['hi', 'en', 'hinglish']).default('hinglish'),
  round_off: z.boolean().default(true),
  discount_limit_bp: z.number().int().min(0).max(10000).default(500),
  discount_limit_paise: z.number().int().min(0).max(1_000_000).default(5000),
  default_credit_limit_paise: z.number().int().min(0).max(100_000_000).default(200000),
  stock_update_time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default('08:30'),
  speak_replies: z.boolean().default(true),
  /** owner's switch: lets the server send phrases / bill photos to the AI provider */
  ai_enabled: z.boolean().default(false),
});
export type ShopSettings = z.infer<typeof ShopSettings>;

export const ShopCreate = z.strictObject({
  name: text(1, 60),
  address: optText(200),
  phone_display: optText(20),
  state_code: z.string().regex(/^\d{2}$/).optional().nullable(),
  gst_scheme: z.enum(['none', 'regular', 'composition']).default('none'),
  gstin: gstin.optional().nullable(),
  upi_vpa: upiVpa.optional().nullable(),
  bill_footer: optText(120),
  settings: ShopSettings.partial().optional(),
  start: z.enum(['empty', 'example']).default('empty'),
});

export const ShopUpdate = z.strictObject({
  name: text(1, 60).optional(),
  address: optText(200),
  phone_display: optText(20),
  state_code: z.string().regex(/^\d{2}$/).optional().nullable(),
  gst_scheme: z.enum(['none', 'regular', 'composition']).optional(),
  bill_footer: optText(120),
  settings: ShopSettings.partial().optional(),
});

/** UPI ID and GSTIN: owner + step-up only (a helper could redirect payments). */
export const ShopPaymentUpdate = z.strictObject({
  upi_vpa: upiVpa.optional().nullable(),
  gstin: gstin.optional().nullable(),
});

// ---------- Members ----------
export const MemberAdd = z.strictObject({ phone, role: z.enum(['manager', 'staff']), name: optText(60) });
export const MemberUpdate = z.strictObject({
  role: z.enum(['manager', 'staff']).optional(),
  status: z.enum(['active', 'suspended']).optional(),
  permissions: z.partialRecord(z.enum(PERMISSIONS), z.boolean()).optional(),
});

// ---------- Catalogue ----------
const alias = text(1, 40);
export const ItemUnit = z.strictObject({ name: z.enum(['peti', 'box', 'bora', 'dozen', 'packet', 'carton', 'dabba', 'kg', 'l']), factor_milli: qtyMilli });

export const ItemCreate = z.strictObject({
  name: text(1, 60),
  unit: unitKind,
  price_paise: pricePaise,
  mrp_paise: pricePaise.optional().nullable(),
  cost_paise: pricePaise.optional().nullable(),
  category: optText(40),
  barcode: z.string().regex(/^[A-Za-z0-9-]{1,32}$/).optional().nullable(),
  low_level_milli: z.number().int().min(0).max(MAX_QTY_MILLI).optional(),
  allow_loose_pcs: z.boolean().optional(),
  aliases: z.array(alias).max(20).optional(),
  units: z.array(ItemUnit).max(10).optional(),
  opening_stock_milli: z.number().int().min(0).max(MAX_QTY_MILLI).optional(),
  needs_details: z.boolean().optional(),
});

/** Starter catalogue import: prices the shopkeeper confirmed on the tick-list screen. */
export const StarterQuery = z.strictObject({ shop_type: z.enum(SHOP_TYPES) });
export const StarterImport = z.strictObject({
  items: z.array(z.strictObject({ key: z.string().min(3).max(80), price_paise: pricePaise.min(1) })).min(1).max(200),
});

export const ItemUpdate = z.strictObject({
  name: text(1, 60).optional(),
  price_paise: pricePaise.optional(),
  mrp_paise: pricePaise.optional().nullable(),
  cost_paise: pricePaise.optional().nullable(),
  category: optText(40),
  barcode: z.string().regex(/^[A-Za-z0-9-]{1,32}$/).optional().nullable(),
  low_level_milli: z.number().int().min(0).max(MAX_QTY_MILLI).optional(),
  allow_loose_pcs: z.boolean().optional(),
  units: z.array(ItemUnit).max(10).optional(),
  needs_details: z.boolean().optional(),
  expected_version: z.number().int().min(1).optional(),
});

export const AliasAdd = z.strictObject({ alias, source: z.enum(['user', 'learned']).default('user') });

// ---------- Customers ----------
export const CustomerCreate = z.strictObject({
  name: text(1, 60),
  nickname: optText(40),
  phone: phone.optional().nullable(),
  area: optText(60),
  credit_limit_paise: paise.optional().nullable(),
  /** udhaar already owed, carried over from the paper khata (needs customer.edit) */
  opening_balance_paise: positivePaise.optional(),
});
export const CustomerUpdate = z.strictObject({
  name: text(1, 60).optional(),
  nickname: optText(40),
  phone: phone.optional().nullable(),
  area: optText(60),
  credit_limit_paise: paise.optional().nullable(),
});

// ---------- Billing ----------
export const BillLine = z.strictObject({
  item_id: uuid,
  qty_milli: qtyMilli,
  /** custom price for this sale only (needs bill.custom_price) */
  unit_price_paise: pricePaise.optional(),
  line_discount_paise: paise.optional(),
});

export const PaymentIn = z.strictObject({
  mode: payMode,
  amount_paise: positivePaise,
  tendered_paise: paise.optional(),
  upi_ref: z.string().regex(/^[A-Za-z0-9]{6,35}$/).optional(),
});

export const BillCreate = z.strictObject({
  client_id: uuid,
  customer_id: uuid.optional().nullable(),
  lines: z.array(BillLine).min(1).max(200),
  discount_paise: paise.optional(),
  payments: z.array(PaymentIn).min(1).max(4),
  /** owner/manager override for credit limit; must come with a step-up token */
  override_credit_limit: z.boolean().optional(),
});

export const BillReturn = z.strictObject({
  client_id: uuid,
  lines: z.array(z.strictObject({ bill_line_id: uuid, qty_milli: qtyMilli })).min(1).max(200),
  refund_mode: z.enum(['cash', 'upi', 'credit']),
  reason: optText(120),
});

export const BillVoid = z.strictObject({ reason: text(3, 120) });

export const KhataPayment = z.strictObject({
  client_id: uuid,
  amount_paise: positivePaise,
  mode: z.enum(['cash', 'upi', 'card']),
  note: optText(120),
});

/** Opening udhaar from the paper khata for a customer who already exists. Once per customer. */
export const KhataOpening = z.strictObject({ client_id: uuid, amount_paise: positivePaise, note: optText(120) });

export const KhataAdjust = z.strictObject({ client_id: uuid, amount_paise: positivePaise, note: text(1, 120) });

// ---------- Stock ----------
export const StockIn = z.strictObject({
  client_id: uuid,
  lines: z.array(z.strictObject({ item_id: uuid, qty_milli: qtyMilli, unit_cost_paise: pricePaise.optional() })).min(1).max(200),
  supplier_invoice_no: optText(30),
  note: optText(120),
});

export const StockAdjust = z.strictObject({
  client_id: uuid,
  item_id: uuid,
  reason: adjustReason,
  /** for damage/expiry/theft/self_use: quantity lost (positive) */
  qty_milli: qtyMilli.optional(),
  /** for count_adjust: the counted quantity on the shelf */
  counted_milli: z.number().int().min(0).max(MAX_QTY_MILLI).optional(),
  note: optText(120),
});

// ---------- Wholesaler bills ----------
export const SupplierBillSave = z.strictObject({
  client_id: uuid,
  supplier_name: text(1, 60),
  bill_no: optText(30),
  bill_date: z.iso.date(),
  total_paise: positivePaise,
  paid_paise: paise,
  add_stock: z.boolean(),
  /** save even though this supplier + bill number was saved before */
  allow_duplicate: z.boolean().optional(),
  lines: z.array(z.strictObject({
    text: text(1, 80),
    qty_text: optText(30),
    total_paise: paise.nullable(),
    item_id: uuid.nullable(),
    qty_milli: qtyMilli.nullable(),
  })).max(100),
});
export const SupplierBillPaid = z.strictObject({ paid_paise: paise });
export const SupplierBillList = z.strictObject({ q: z.string().max(60).optional(), limit: z.coerce.number().int().min(1).max(200).default(100) });

// ---------- AI help ----------
export const AiVoice = z.strictObject({ text: text(1, 1000) });
export const AiAsk = z.strictObject({ question: text(1, 200) });
/** A shrunk JPEG photo, base64. */
export const PhotoUpload = z.strictObject({ image: z.string().min(100).max(1_900_000).regex(/^[A-Za-z0-9+/]+={0,2}$/) });

// ---------- Expenses ----------
export const ExpenseCreate = z.strictObject({
  client_id: uuid,
  category: expenseCategory,
  amount_paise: positivePaise,
  mode: z.enum(['cash', 'upi', 'card']).default('cash'),
  note: optText(120),
});

// ---------- Reports ----------
export const ReportQuery = z.strictObject({
  period: z.enum(['today', 'yesterday', '7d', '30d', 'this_week', 'last_week', 'this_month', 'last_month', 'fy', 'custom']).default('today'),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
});

export const ListQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  before: z.iso.datetime({ offset: true }).optional(),
  q: z.string().max(60).optional(),
  include_archived: z.enum(['true', 'false']).optional(),
});

export const PrivacyRequest = z.strictObject({ kind: z.enum(['export', 'erase_account']) });
