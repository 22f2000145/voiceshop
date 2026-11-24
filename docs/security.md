# Security design

| Area | What is done |
|---|---|
| Tenant isolation | Every shop table has `FORCE ROW LEVEL SECURITY`; the API connects as `vs_app` (not owner, no BYPASSRLS); the shop id comes only from the signed token; tests try cross-shop reads and writes on every table |
| Database roles | `vs_owner` runs migrations; `vs_app` (API) has no UPDATE/DELETE on history tables; `vs_jobs` (retention) bypasses RLS but holds only the grants it needs |
| Auth | 6-digit OTP (hashed, 5 min, 5 tries, 30 s resend, 5/hour/number in DB, per-IP limits, same answer for any number); Ed25519 JWT access tokens (15 min, in memory only); rotating refresh token in an `httpOnly; SameSite=Strict; Path=/v1/auth` cookie with reuse detection that kills the whole session family |
| CSRF | The API uses Bearer tokens; the two cookie endpoints require a custom header and same Origin / Fetch-Metadata |
| SIM swap | Staff: a new device waits for approval from an existing device (More → Devices) or a 24 h cool-off (`NEW_DEVICE_COOLOFF_HOURS`). Owners: ticking the owner box skips the wait, so the OTP alone lets a new device in. **Anyone who can receive the owner's OTP can sign in as the owner**; consider also asking for the PIN before going live |
| PIN | argon2id (Node built-in, OWASP parameters); weak PINs rejected (1234, 1111, 2580…); lockout with back-off; 10 failures on your own device revoke all sessions; staff typing wrong owner PINs cannot log the owner out |
| Risky actions | Single-use, 5-minute, device-bound owner approval token (owner PIN) for: void, UPI/GSTIN change, staff changes, export, account delete, customer erase, credit-limit override, staff discounts above limit, staff returns and stock adjustments. Staff can never void, change prices or see cost |
| Money integrity | Integer paise; the server recomputes every total with the same `packages/core` code; DB checks `total = subtotal − discount + round_off` and Σ lines = subtotal at commit; bills, lines, ledger, stock movements, expenses and audit log are append-only (triggers + no UPDATE/DELETE grants); payments only move forward in status; opening udhaar at most once per customer (unique index) |
| Idempotency | Every write that moves money or stock takes a `client_id`; retries return the stored result; a different body, or a different user, gets 409 |
| Personal data | Phone numbers encrypted with AES-256-GCM (per-shop HKDF keys) and looked up by keyed HMAC (per shop, so customers cannot be linked across shops); masked for staff in lists; never logged; a customer can be erased on request (ledger amounts kept, name and phone removed) |
| WhatsApp | Click-to-send only: the server builds a `wa.me` link and nothing is sent automatically. The link contains the customer's number, so each kind is gated by the permission of the action it follows (billing, taking a payment); reminders need `customer.edit` (owner/manager) |
| Audit | Hash-chained audit log of every change (who, device, before/after); `GET /v1/audit/verify` checks the chain |
| Web hardening | Strict CSP (no inline script/style, no eval), frame-ancestors none, nosniff, no-referrer, `Permissions-Policy` mic only, `Cache-Control: no-store` on the API, 256 KB body limit, strict schemas (unknown fields rejected), parameterised SQL only, CSV formula-injection escaping, no stack traces in errors |
| Supply chain | Exact version pins, lockfile, `npm audit` clean, CI audit gate |

## Before going live

- Connect the SMS webhook to a DLT-registered SMS gateway ([sms.md](sms.md)); anyone who can read the webhook's logs can read OTPs, so keep log saving off there. The server refuses to start in production with the console provider.
- Rate limits are in process memory: use Redis before running more than one server. Set `TRUST_PROXY=true` behind a load balancer.
- Secrets (`FIELD_KEY`, peppers, `JWT_PRIVATE_KEY`) in a secrets manager, not in a file on the server. Losing `FIELD_KEY` means losing every stored phone number.
- External penetration test; privacy notice and terms reviewed by a lawyer; GST rules checked by a CA; backups and a restore drill on the managed PostgreSQL.
