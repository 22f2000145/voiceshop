# AI help (optional, free tier)

| Feature | Where | Sent to the AI | Then |
|---|---|---|---|
| Unclear voice phrase | Billing | the phrase (long numbers masked) + up to 60 item names | check sheet listing every item before anything is added |
| Wholesaler bill photo | Stock → Wholesaler ke bill | the photo, shrunk, location removed | the photo is stored first; every line is reviewed; saving adds stock once |
| Report question | Reports | only the question | AI picks a report; numbers come from our database |

Customer records, sales, prices and stock levels are not sent. A name the shopkeeper says or types, or anything printed on a bill, is.
AI is used only when the normal parser finds no match, and does nothing unless the owner switches it on (More → shop settings → AI madad).

## Setup

1. Get a free key: Groq (console.groq.com) or Gemini (aistudio.google.com).
2. In `apps/server/.env`: `AI_PROVIDER=groq` (or `gemini`) and `AI_API_KEY=...`. Restart the server. Never put the key in the web app.
3. Switch on "AI madad" in the app.

## Which provider (checked 2026-11-24; free limits and terms change)

| | Groq (recommended) | Gemini free tier |
|---|---|---|
| Your data | Not retained by default (may log up to 30 days for faults/abuse; can be turned off in Data Controls) | Used to improve Google products; human reviewers may read it; "do not submit sensitive, confidential, or personal information" |
| Default model | `qwen/qwen3.8-27b` | `gemini-3.5-flash-lite` |
| Limits | see console.groq.com/settings/limits | see AI Studio rate limits page |

Our own caps (shared key): 10 calls/min per user, 100/day per shop, 25/min and 900/day per server. They are counted in memory.
Groq keeps data in the US; mention the AI provider in the privacy notice before real shops use it.
