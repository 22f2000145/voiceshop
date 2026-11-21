# VoiceShop: web edition (phase 1)

Voice-first billing, khata and stock for small Indian shops. This is the **web application** built from
`VoiceShop_Complete_Spec.md` (put a copy at `spec/VoiceShop_Complete_Spec.md`); the Android app comes next and will reuse `packages/core` unchanged.

```
packages/core     parser (Hindi/English/Hinglish), money & bill maths, units, permissions, zod schemas: shared by web + server
apps/server       Fastify API, PostgreSQL schema with row-level security, auth, jobs, 106 endpoint/security tests
apps/web          React + Vite PWA-style web app, browser speech recognition, owner-PIN approvals
spec/voice-corpus parser test corpus (Appendix A format) and test catalogue
```

## Run it locally

```bash
npm install
(cd node_modules/@embedded-postgres/linux-x64 && node scripts/hydrate-symlinks.js)   # once, restores Postgres lib links

npm run db:start        # terminal 1: local PostgreSQL 17 on 127.0.0.1:54329, creates roles, migrates, writes apps/server/.env
npm run dev:server      # terminal 2: API on 127.0.0.1:8080 (OTP codes are printed to this console in development)
npm run dev:web         # terminal 3: open http://localhost:5173 in Chrome (needed for voice)
```

Tests: `npm test` (each run spins up its own throwaway Postgres). Typecheck: `npm run typecheck`.

Production-like single process: `npm run build -w @voiceshop/web`, then run the server with
`STATIC_DIR=apps/web/dist PUBLIC_ORIGIN=https://your.domain NODE_ENV=production`.

## What is built (spec phase P1, adapted to web)

Onboarding (OTP, PIN, start empty / example shop) · catalogue with aliases, pack units, price history, archive ·
voice + typed billing (one-sentence multi-item, amount-based, sawa/saadhe/paune/pav/dedh/dhai, bora/peti/dozen),
ambiguity cards with alias learning, hold/resume up to 5 bills, undo, draft survives reload · cash with change,
UPI QR (exact amount) with manual "received" confirmation, card, udhaar with credit-limit check ·
returns (credit notes, proportional refunds), voids (reason + owner PIN) · khata ledger, payments, WhatsApp statement ·
stock in with weighted average cost, damage/expiry/theft/self-use/count adjustments, negative stock flagged,
daily stock update groups · expenses · reports (sales, profit estimate, payment split, top items, by hour/day,
udhaar, staff voids/returns) · staff and managers with the spec 3.2 permission matrix · device management ·
hash-chained audit log · CSV export · customer erase · account deletion with a waiting period.

## Security design (summary)

| Area | What is done |
|---|---|
| Tenant isolation | Every shop table has `FORCE ROW LEVEL SECURITY`; API connects as `vs_app` (not owner, no BYPASSRLS); shop id comes only from the signed token; tests try cross-shop reads/writes on every table |
| Auth | 6-digit OTP (hashed, 5 min, 5 tries, 30 s resend, 5/hour/number in DB, per-IP limits, same answer for any number); Ed25519 JWT access tokens (15 min, in memory only); rotating refresh token in `httpOnly; SameSite=Strict; Path=/v1/auth` cookie with reuse detection that kills the whole session family |
| CSRF | API uses Bearer tokens; the two cookie endpoints require a custom header and same Origin / Fetch-Metadata |
| SIM-swap | A second device waits for approval from an existing device or a 24 h cool-off; the owner sees pending devices and can block them |
| PIN | argon2id (Node built-in, OWASP parameters); weak PINs rejected; lockout with back-off; 10 failures on own device revoke all sessions; staff typing wrong owner PINs cannot log the owner out |
| Risky actions | Single-use, 5-minute, device-bound owner approval token (owner PIN) for: void, UPI/GSTIN change, staff changes, export, account delete, customer erase, credit-limit override, staff discounts above limit, staff returns and stock adjustments. Staff can never void, change prices or see cost |
| Money integrity | Integer paise; server recomputes every total with the same `packages/core` code; DB checks `total = subtotal − discount + round_off` and Σ lines = subtotal at commit; bills, lines, ledger, stock movements, expenses and audit log are append-only (triggers + no UPDATE/DELETE grants); payments only move forward in status |
| Idempotency | Every write that moves money or stock takes a `client_id`; retries return the stored result; a different body, or a different user, gets 409 |
| Personal data | Phone numbers encrypted with AES-256-GCM (per-shop HKDF keys) and looked up by keyed HMAC (per shop, so customers cannot be linked across shops); masked for staff; never logged |
| Web hardening | Strict CSP (no inline script/style, no eval), frame-ancestors none, nosniff, no-referrer, `Permissions-Policy` mic only, `Cache-Control: no-store` on API, 256 KB body limit, strict schemas (unknown fields rejected), parameterised SQL only, CSV formula-injection escaping, no stack traces in errors |
| Supply chain | Exact version pins, lockfile, `npm audit` clean, CI audit gate |

## Not done yet / differences from the spec

- **Web, not offline-first.** The browser talks to the server directly; there is no SQLite/outbox sync yet. Drafts
  and held bills live in `localStorage` (item names and quantities only, no tokens). The sync protocol (spec 8) arrives with the Android app.
- **Voice** uses the browser's Web Speech API. In Chrome, recognition may be processed by Google's servers. This is stated on the sign-in screen and must be in the privacy notice.
- **SMS:** only a console provider (development) exists. Production needs a DLT-registered SMS provider adapter (`src/lib/sms.ts`). The server refuses to start in production with the console provider.
- **Rate limits** are in-process memory. Use Redis before running more than one instance. Set `TRUST_PROXY=true` behind a load balancer.
- **Not built:** GST invoices, suppliers, batches/expiry, printer, cash drawer, LLM fallback, WhatsApp API (all P2/P3). Categories are a text field rather than a table, and stock movements are not partitioned yet.
- **The parser corpus (74 lines) was written by us.** It must be replaced and grown with real shop utterances before trusting the accuracy number.
- **Before launch:** external penetration test, privacy notice and terms reviewed by a lawyer, GST rules checked by a CA, backups and restore drill on the managed Postgres.
