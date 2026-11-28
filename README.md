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
npm run dev:server   # terminal 2: API on http://127.0.0.1:8080. Login OTPs are printed here (by default)
npm run dev:web      # terminal 3: open http://localhost:5173
```

Always open `localhost:5173` (not `127.0.0.1`). A different address counts as a new device.

### Optional settings (`apps/server/.env`)

| Setting | Gives you | Guide |
|---|---|---|
| `SMS_PROVIDER=console` (default), `gchat` or `webhook` | Where login codes go: server log, a Google Chat space (testing only), or your SMS webhook | [docs/sms.md](docs/sms.md) |
| `AI_PROVIDER=groq` or `gemini`, `AI_API_KEY=` | AI help; the owner also switches it on under More → Dukaan settings | [docs/ai.md](docs/ai.md) |

**Never commit keys or webhook URLs.** They belong only in `apps/server/.env`, which Git ignores. Only the blank [`.env.example`](apps/server/.env.example) is shared. If a key is ever exposed, replace it at the provider.

After pulling new code, run `npm run db:start` again: it applies new database migrations.

| Command | Does |
|---|---|
| `npm test` | All tests (core + server; each run starts its own throwaway database) |
| `npm run test:e2e -w @voiceshop/web` | Browser tests: builds the web app, runs it in Chromium (phone size) against the real API, a throwaway database, a fake microphone and a scripted AI. Once: `npx playwright install chromium` |
| `npm run sms:test` | Local receiver that prints OTPs when `SMS_PROVIDER=webhook` points at it |
| `npm run typecheck` | TypeScript check of all three parts |
| `npm run build -w @voiceshop/web` | Production build of the web app into `apps/web/dist` |

To run it on a server, see the settings in [`apps/server/.env.example`](apps/server/.env.example) and [docs/security.md](docs/security.md#before-going-live).

## What's where

```
packages/core/     Shared logic, no I/O: voice parser, money and bill maths, units, permissions, input schemas
  src/parser.ts      sentence → commands        src/bill.ts         totals, discounts, returns
  src/normalize.ts   Hindi/English spellings    src/permissions.ts  owner / manager / staff rules
  src/spoken-list.ts pauses, transcripts        src/starter.ts      ready-made item lists
  test/voice-corpus/ sample shop sentences the parser is measured against

apps/server/       API (Fastify + PostgreSQL)
  src/routes/        one file per area: auth, shops, items, customers, billing, stock, expenses, reports, whatsapp,
                     supplier-bills, ai
  src/lib/           crypto, tokens, rate limits, SMS, AI client, WhatsApp message text
  migrations/        database schema, in order (add a new file; never edit an applied one)

apps/web/          React web app
  src/screens/       Billing (own folder), Items, Khata, Stock, Reports, More
  src/voice.ts       microphone and speech        src/api.ts   API calls and login tokens

docs/              architecture.md · voice.md · security.md · ai.md · sms.md
```

Start with [docs/architecture.md](docs/architecture.md) for how the parts fit together. To teach the voice parser a new word, see [docs/voice.md](docs/voice.md).

## What it does today

- **Login:** phone OTP, PIN, owner box at login (skips the new-device wait), device approval for staff, owner PIN for risky actions.
- **Billing:** by voice or typing. Several items in one sentence, amount-based ("100 rs ka tel"), sawa/saadhe/paune/dedh/dhai, half/quarter, ml/g, peti/bora/dozen packs. List mode (say everything, then "done"). Hold up to 5 bills, undo. The draft survives a reload.
- **Ready list:** kirana (169 items), medical, hardware, stationery, imported in one tap; oil and milk by kg or litre.
- **AI help (optional, off by default):** unclear spoken lists, report questions, reading wholesaler bills. It only proposes; a person confirms.
- **Payment:** cash with change, UPI QR for the exact amount, card, udhaar with a credit limit. Returns, voids (reason + owner PIN).
- **Khata:** customers, opening udhaar from the paper khata, payments received, edit customer, erase on request.
- **Stock:** stock in with average cost, damage/expiry/count adjustments, low-stock alerts, pack sizes.
- **Wholesaler bills:** photo stored, AI reads it, checked lines add stock and cost once, amount owed per wholesaler.
- **WhatsApp (click-to-send):** bill receipt, udhaar reminder with UPI ID, payment received, owner's daily summary.
- **Reports:** sales, estimated profit, payment split, top items, udhaar, staff voids/returns, expenses. Audit log, CSV export.
- **Staff:** managers and staff with fixed permissions the owner can adjust.

## Still to do

| | |
|---|---|
| Next | Connect the SMS webhook to a DLT gateway ([docs/sms.md](docs/sms.md); needed before any real shop can log in) |
| Then | Hosting (AWS Mumbai) · pilot with 10–20 shops · grow the voice corpus with real shop sentences |
| Later (phase 2+) | Android app with offline sync · GST invoices · printer · automatic WhatsApp (Business API) |

Known limits: the web app needs the internet (no offline mode until Android); the voice corpus was written by us, not recorded in shops; Ready list prices and kg/litre factors are rough starting values.
