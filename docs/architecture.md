# How VoiceShop is built

Three parts. The web app and the server share one library, so a bill is calculated with exactly the same code in the browser and on the server, and the Android app will reuse it as well.

```
 Browser (apps/web)                      Server (apps/server)                     PostgreSQL
 ┌──────────────────────┐   HTTPS/JSON   ┌───────────────────────────┐            ┌──────────────────┐
 │ mic → speech-to-text │ ─────────────► │ Fastify routes (/v1/...)  │ ─────────► │ one database,    │
 │ parser (core)        │                │ check token + permission  │  as vs_app │ every shop table │
 │ draft bill (core)    │ ◄───────────── │ recompute totals (core)   │ ◄───────── │ row-level secure │
 └──────────────────────┘                └───────────────────────────┘            └──────────────────┘
            ▲                                         ▲
            └──────────── packages/core ──────────────┘
              parser · money · bill maths · units · permissions · input schemas
```

## Where to find what

| I want to change… | Look in |
|---|---|
| What a spoken sentence means | `packages/core/src/parser.ts`, `normalize.ts` (spellings), `numbers.ts`; see [voice.md](voice.md) |
| How a quantity becomes kg / litre / pieces | `packages/core/src/resolve.ts` |
| Bill totals, discounts, round-off, returns | `packages/core/src/bill.ts`, `money.ts` |
| Who may do what (owner / manager / staff) | `packages/core/src/permissions.ts` |
| What the API accepts | `packages/core/src/schemas.ts` (zod; unknown fields are rejected) |
| An API endpoint | `apps/server/src/routes/<area>.ts` (table below) |
| Database tables | `apps/server/migrations/*.sql` (never edit an applied one; add a new numbered file) |
| WhatsApp message text | `apps/server/src/lib/whatsapp.ts` |
| A screen | `apps/web/src/screens/` (billing has its own folder) |
| Mic / speech | `apps/web/src/voice.ts` |
| Buttons, modals, PIN pad, money formatting | `apps/web/src/ui.tsx` |
| Calling the API, login tokens | `apps/web/src/api.ts` |

### Server routes

| File | Endpoints |
|---|---|
| `auth.ts` | OTP login, token refresh, logout, PIN, owner approvals, devices |
| `shops.ts` | `/me`, create shop, shop settings, UPI ID, staff members |
| `items.ts` | Catalogue: items, aliases (other names), pack sizes, price history, stock movements |
| `supplier-bills.ts` | Wholesaler bills: photo (`supplier_bill_images`), checked lines, stock-in, amount owed. Saved bills are locked by a trigger; purchases are reported apart from profit |
| `customers.ts` | Customers and khata: opening udhaar, payments received, erase on request |
| `billing.ts` | Bills, voids, returns, pending UPI payments |
| `stock.ts` | Stock in, adjustments (damage, expiry, count…), daily stock-update list |
| `expenses.ts` | Shop expenses |
| `reports.ts` | Sales / profit / udhaar reports, audit log, CSV export, account deletion |
| `whatsapp.ts` | Click-to-send WhatsApp links (receipt, reminder, payment received, daily summary) |

Every route follows the same pattern:

```ts
app.post('/customers/:id/payments', async (req) => {
  const body = parse(schemas.KhataPayment, req.body);      // 1. validate input (core schema)
  return inShop(svc, req, async (ctx) => {                 // 2. one DB transaction, scoped to the caller's shop
    await ctx.require('khata.payment');                    // 3. permission check (may ask for owner PIN)
    return idempotent(ctx, body.client_id, ..., async () => { // 4. a retried request returns the same result
      ...                                                  // 5. do the work with ctx.db
      await ctx.audit('khata.payment', ...);               // 6. append to the hash-chained audit log
    });
  });
});
```

`apps/server/src/context.ts` holds `inShop`, `require`, `idempotent` and `audit`.

## Rules the code relies on

- **Money is integer paise** (₹12.50 = `1250`). **Quantities are integer thousandths** of the item's unit (1.5 kg = `1500`, 500 ml of a litre item = `500`). No floats anywhere.
- **The server recomputes every bill.** The browser's total is a preview only.
- **History is never edited.** Bills, bill lines, the khata ledger, stock movements, expenses and the audit log are append-only. A mistake is corrected by a new entry (void, return, adjustment), never by changing an old row. The database enforces this with triggers and grants.
- **The shop comes from the login token, never from the request.** PostgreSQL row-level security makes cross-shop reads and writes impossible even if a route forgets a filter.

## Tests

`npm test` runs everything. Each server test run starts its own throwaway PostgreSQL.

| Where | What |
|---|---|
| `packages/core/test/core.test.ts` | Money, bill maths (property-based), units, parser cases, permissions |
| `packages/core/test/corpus.test.ts` + `voice-corpus/` | Parser accuracy against a list of real-style shop sentences |
| `apps/server/test/*.test.ts` | Every endpoint, permissions, cross-shop isolation, append-only rules, login security |
| `apps/server/test/routes.test.ts` | Fails if a new endpoint is added without being listed (so nothing is exposed by accident) |

| `apps/web/e2e/*.spec.ts` | Browser tests of every screen (Playwright, Chromium at phone size): login, billing by typing and by voice (fake mic, Devanagari too), payments, khata, stock, items, wholesaler bills, staff permissions, reports, double taps, XSS/CSP. `e2e/server.ts` starts the real API + a throwaway database; tests read OTPs and script the AI through a separate test-only port |
