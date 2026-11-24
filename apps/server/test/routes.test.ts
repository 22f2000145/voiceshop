import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, login, setupApp, uuid, type Ctx } from './helpers';

let c: Ctx;
beforeAll(async () => {
  c = await setupApp();
});
afterAll(async () => c.close());

// Every endpoint must appear here; adding a route without updating this list fails CI.
const PUBLIC = ['GET /v1/health', 'POST /v1/auth/otp/request', 'POST /v1/auth/otp/verify'];
const COOKIE = ['POST /v1/auth/token/refresh', 'POST /v1/auth/logout'];
const USER_ONLY = ['GET /v1/me', 'POST /v1/shops', 'POST /v1/auth/pin', 'POST /v1/auth/pin/verify', 'GET /v1/auth/devices',
  'POST /v1/auth/devices/:id/approve', 'POST /v1/auth/devices/:id/revoke', 'POST /v1/auth/approve'];
const SHOP = [
  'GET /v1/ai/status', 'POST /v1/ai/voice', 'POST /v1/ai/ask', 'POST /v1/ai/supplier-bills/:id/read',
  'POST /v1/supplier-bills', 'GET /v1/supplier-bills', 'GET /v1/supplier-bills/:id', 'GET /v1/supplier-bills/:id/image',
  'POST /v1/supplier-bills/:id/save', 'POST /v1/supplier-bills/:id/paid', 'DELETE /v1/supplier-bills/:id',
  'GET /v1/catalogue/starter', 'POST /v1/catalogue/starter/import',
  'GET /v1/shops/current', 'PATCH /v1/shops/current', 'PUT /v1/shops/current/payment-settings', 'DELETE /v1/shops/current/example-data',
  'GET /v1/members', 'POST /v1/members', 'PATCH /v1/members/:userId', 'DELETE /v1/members/:userId',
  'GET /v1/items', 'GET /v1/items/:id', 'POST /v1/items', 'PATCH /v1/items/:id', 'POST /v1/items/:id/archive',
  'POST /v1/items/:id/aliases', 'DELETE /v1/items/:id/aliases/:aliasId', 'GET /v1/items/:id/movements',
  'GET /v1/customers', 'GET /v1/customers/:id', 'POST /v1/customers', 'PATCH /v1/customers/:id', 'GET /v1/customers/:id/ledger',
  'POST /v1/customers/:id/payments', 'POST /v1/customers/:id/opening', 'POST /v1/customers/:id/erase',
  'POST /v1/bills', 'GET /v1/bills', 'GET /v1/bills/:id', 'POST /v1/bills/:id/void', 'POST /v1/bills/:id/returns',
  'GET /v1/payments/pending', 'POST /v1/payments/:id/confirm',
  'GET /v1/whatsapp/bills/:id', 'GET /v1/whatsapp/customers/:id/reminder', 'GET /v1/whatsapp/customers/:id/payments/:paymentId', 'GET /v1/whatsapp/daily-summary',
  'POST /v1/stock/in', 'POST /v1/stock/adjust', 'GET /v1/stock/update',
  'POST /v1/expenses', 'GET /v1/expenses',
  'GET /v1/reports/summary', 'GET /v1/audit', 'GET /v1/audit/verify', 'GET /v1/exports/:entity',
  'POST /v1/privacy/delete-account', 'DELETE /v1/privacy/delete-account',
];

const fill = (url: string) => url.replace(/:entity/, 'items').replace(/:[a-zA-Z]+/g, () => uuid());

describe('route inventory', () => {
  it('every registered route is classified', () => {
    const all = c.app.routeList.map((r) => `${r.method} ${r.url}`).sort();
    expect(all).toEqual([...PUBLIC, ...COOKIE, ...USER_ONLY, ...SHOP].sort());
  });

  it('every non-public route rejects requests without a token', async () => {
    for (const r of [...USER_ONLY, ...SHOP]) {
      const [m, u] = r.split(' ') as [string, string];
      const res = await caller(c)(m, fill(u), m === 'GET' || m === 'DELETE' ? undefined : {});
      expect({ r, s: res.statusCode }).toEqual({ r, s: 401 });
    }
  });

  it('cookie routes refuse requests without the CSRF header', async () => {
    for (const r of COOKIE) {
      const [m, u] = r.split(' ') as [string, string];
      const res = await caller(c)(m, u, {});
      expect({ r, s: res.statusCode }).toEqual({ r, s: 403 });
    }
  });

  it('shop routes refuse a token without a shop', async () => {
    const s = await login(c);
    for (const r of SHOP) {
      const [m, u] = r.split(' ') as [string, string];
      const res = await caller(c, s)(m, fill(u), m === 'GET' || m === 'DELETE' ? undefined : {});
      // 400 is fine where body validation runs first; it must never succeed
      expect({ r, ok: [400, 403].includes(res.statusCode) }).toEqual({ r, ok: true });
    }
  });
});
