export type Role = 'owner' | 'manager' | 'staff';

export const PERMISSIONS = [
  'bill.create',
  'bill.discount_over_limit',
  'bill.custom_price',
  'bill.credit',
  'bill.void',
  'bill.return',
  'khata.payment',
  'stock.in',
  'stock.adjust',
  'item.create',
  'item.edit',
  'item.price',
  'item.archive',
  'cost.view',
  'report.full',
  'report.basic',
  'customer.create',
  'customer.edit',
  'customer.credit_limit',
  'customer.erase',
  'expense.create',
  'expense.view_all',
  'shop.edit',
  'shop.payment_settings',
  'members.manage',
  'devices.manage',
  'audit.view',
  'data.export',
  'account.delete',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

/** allow = go ahead; pin = only with a fresh owner PIN approval; deny = never (spec 3.2). */
export type Access = 'allow' | 'pin' | 'deny';

const ALL = new Set<Permission>(PERMISSIONS);

/** Never granted to anyone but the owner, whatever the overrides say. */
export const OWNER_ONLY = new Set<Permission>(['shop.payment_settings', 'members.manage', 'devices.manage', 'data.export', 'account.delete']);

/** Need a fresh PIN even for the owner (spec 10.2.6). */
export const STEP_UP_REQUIRED = new Set<Permission>([
  'bill.void', 'shop.payment_settings', 'members.manage', 'devices.manage', 'data.export', 'account.delete', 'customer.erase',
]);

const MANAGER: Partial<Record<Permission, Access>> = {
  'bill.void': 'pin',
  'customer.erase': 'pin',
};

const STAFF: Partial<Record<Permission, Access>> = {
  'bill.create': 'allow',
  'bill.credit': 'allow',
  'khata.payment': 'allow',
  'stock.in': 'allow',
  'item.create': 'allow',
  'report.basic': 'allow',
  'customer.create': 'allow',
  'expense.create': 'allow',
  'bill.discount_over_limit': 'pin',
  'bill.return': 'pin',
  'stock.adjust': 'pin',
  'bill.custom_price': 'pin',
};

export function defaultAccess(role: Role, p: Permission): Access {
  if (role === 'owner') return STEP_UP_REQUIRED.has(p) ? 'pin' : 'allow';
  if (OWNER_ONLY.has(p)) return 'deny';
  if (role === 'manager') return MANAGER[p] ?? 'allow';
  return STAFF[p] ?? 'deny';
}

/** Access level after the owner's per-member overrides (true = allow, false = deny). */
export function access(role: Role, p: Permission, overrides: Partial<Record<string, boolean>> = {}): Access {
  if (!ALL.has(p)) return 'deny';
  if (role === 'owner') return defaultAccess(role, p);
  if (OWNER_ONLY.has(p)) return 'deny';
  const o = overrides[p];
  if (o === true) return STEP_UP_REQUIRED.has(p) ? 'pin' : 'allow';
  if (o === false) return 'deny';
  return defaultAccess(role, p);
}

/** True when the action can be done right now without any PIN. */
export function can(role: Role, p: Permission, overrides: Partial<Record<string, boolean>> = {}): boolean {
  return access(role, p, overrides) === 'allow';
}

/** Permissions usable without a PIN (for UI). */
export function permissionSet(role: Role, overrides: Partial<Record<string, boolean>> = {}): Permission[] {
  return PERMISSIONS.filter((p) => can(role, p, overrides));
}

/** Permissions usable with an owner PIN (for UI). */
export function pinPermissionSet(role: Role, overrides: Partial<Record<string, boolean>> = {}): Permission[] {
  return PERMISSIONS.filter((p) => access(role, p, overrides) === 'pin');
}
