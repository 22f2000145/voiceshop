# VoiceShop

Voice-first billing, khata (udhaar) and stock for small Indian kirana shops. The shopkeeper says
*"do kilo atta, half litre doodh, teen maggi … done"* in Hindi, English or Hinglish, and the bill is made.

This repository is the **web edition** (phase 1). The Android app comes next and will reuse `packages/core` unchanged.

## Run it on your computer

Needs Node.js 24 (same as CI) and Chrome (for voice).

```bash
npm install
(cd node_modules/@embedded-postgres/linux-x64 && node scripts/hydrate-symlinks.js)   # once, after install

npm run db:start     # terminal 1: local PostgreSQL, creates apps/server/.env, runs migrations
npm run dev:server   # terminal 2: API on http://127.0.0.1:8080. Login OTPs are printed here
npm run dev:web      # terminal 3: open http://localhost:5173
```

Always open `localhost:5173` (not `127.0.0.1`). A different address counts as a new device and has to be approved.

| Command | Does |
|---|---|
| `npm test` | All tests (core + server; each run starts its own throwaway database) |
| `npm run typecheck` | TypeScript check of all three parts |
| `npm run build -w @voiceshop/web` | Production build of the web app into `apps/web/dist` |

To run it on a server, see the settings in [`apps/server/.env.example`](apps/server/.env.example) and [docs/security.md](docs/security.md#before-going-live).

## What's where

```
packages/core/     Shared logic, no I/O: voice parser, money and bill maths, units, permissions, input schemas
  src/parser.ts      sentence → commands        src/bill.ts         totals, discounts, returns
  src/normalize.ts   Hindi/English spellings    src/permissions.ts  owner / manager / staff rules
  test/voice-corpus/ sample shop sentences the parser is measured against

apps/server/       API (Fastify + PostgreSQL)
  src/routes/        one file per area: auth, shops, items, customers, billing, stock, expenses, reports, whatsapp
  src/lib/           crypto, tokens, rate limits, SMS, WhatsApp message text
  migrations/        database schema, in order (add a new file; never edit an applied one)

apps/web/          React web app
  src/screens/       Billing (own folder), Items, Khata, Stock, Reports, More
  src/voice.ts       microphone and speech        src/api.ts   API calls and login tokens

docs/              architecture.md · voice.md · security.md
```

Start with [docs/architecture.md](docs/architecture.md) for how the parts fit together. To teach the voice parser a new word, see [docs/voice.md](docs/voice.md).

## What it does today

- **Login:** phone OTP, PIN, new-device approval, owner PIN for risky actions.
- **Billing:** by voice or typing. Several items in one sentence, amount-based ("100 rs ka tel"), sawa/saadhe/paune/dedh/dhai, half/quarter, ml/g, peti/bora/dozen packs. List mode (say everything, then "done"). Hold up to 5 bills, undo. The draft survives a reload.
- **Payment:** cash with change, UPI QR for the exact amount, card, udhaar with a credit limit. Returns, voids (reason + owner PIN).
- **Khata:** customers, opening udhaar from the paper khata, payments received, edit customer, erase on request.
- **Stock:** stock in with average cost, damage/expiry/count adjustments, low-stock alerts, pack sizes.
- **WhatsApp (click-to-send):** bill receipt, udhaar reminder with UPI ID, payment received, owner's daily summary.
- **Reports:** sales, estimated profit, payment split, top items, udhaar, staff voids/returns, expenses. Audit log, CSV export.
- **Staff:** managers and staff with fixed permissions the owner can adjust.

## Still to do

| | |
|---|---|
| Next | Starter catalogue for new shops · real SMS provider for OTP (needed before any real shop can log in) |
| Then | Hosting (AWS Mumbai) · pilot with 10–20 shops · grow the voice corpus with real shop sentences |
| Later (phase 2+) | Android app with offline sync · GST invoices · suppliers · printer · automatic WhatsApp (Business API) |

Known limits: the web app needs the internet (no offline mode until Android); the web screens have no automated tests yet; the voice corpus was written by us, not recorded in shops.
