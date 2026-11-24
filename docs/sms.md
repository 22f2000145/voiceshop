# Login codes by SMS (webhook)

```
VoiceShop server ──signed POST──▶ your webhook (n8n / cloud function) ──▶ SMS gateway (MSG91, Fast2SMS…) ──▶ phone
```

The webhook is only the bridge. A real Indian SMS still needs an SMS gateway and DLT registration.

## The request we send

```
POST <SMS_WEBHOOK_URL>
content-type: application/json
x-voiceshop-signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>

{"event":"otp","id":"<uuid>","to":"+919876543210","code":"123456"}
```

Answer 2xx within 8 seconds, **after** the gateway accepts the SMS. Anything else shows the user "Could not send the code".
There is no automatic retry. Redirects are refused.

## Steps

1. **DLT (start first, approval takes days).** Register as a Principal Entity on an operator's DLT portal (Jio, Airtel, Vi or BSNL), then register a sender ID (header) and an OTP template, for example: `{#var#} is your VoiceShop login code. Valid for 5 minutes. Do not share it.`
2. **Gateway.** Open an account with an Indian SMS gateway, add the DLT entity ID, sender ID and template, and get an API key. Keep the key only in the webhook.
3. **Webhook.** In n8n: *Webhook* node (POST, **Raw Body on**, Respond using "Respond to Webhook" node) → verify the signature → *HTTP Request* node calling the gateway with `to` and `code` (body format: see your gateway's OTP API docs) → *Respond to Webhook* 200. Send the gateway's failure back as a 5xx.
   - Reject when `t` is more than 5 minutes old, or when the HMAC does not match (compare in constant time). `apps/server/scripts/sms-receiver.ts` is a working example.
   - **Turn off saving of executions, both successful and failed.** Otherwise every OTP sits readable in the n8n history.
4. **Server settings** (`apps/server/.env` or your secrets manager):
   ```
   SMS_PROVIDER=webhook
   SMS_WEBHOOK_URL=https://...
   SMS_WEBHOOK_SECRET=...        # openssl rand -hex 32, same value in the webhook
   ```
5. **Check** by logging in with your own number.

## Try it locally, no SMS account needed

In `apps/server/.env` set `SMS_PROVIDER=webhook`, `SMS_WEBHOOK_URL=http://127.0.0.1:9099` and `SMS_WEBHOOK_SECRET` (`openssl rand -hex 32`).
Run `npm run sms:test` in one terminal (it prints each verified OTP), and start the server in another. Plain http is refused in production.

## Test codes in Google Chat

Testing only: everyone in the space can read the codes, and the server refuses `gchat` in production.

1. In Google Chat on the web, create a space with only yourself in it (needs a Google Workspace account).
2. Space name → **Apps & integrations** → **Webhooks** → add one named `VoiceShop`, and copy its URL. The URL is a secret.
3. In `apps/server/.env`: `SMS_PROVIDER=gchat` and `GCHAT_WEBHOOK_URL=<the URL>`, no quotes. Restart the server.
