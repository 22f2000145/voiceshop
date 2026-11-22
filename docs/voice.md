# How voice works, and how to teach it a new word

## From speech to a bill line

```
"हाफ लीटर दूध, दो मैगी … डन"
   │  Chrome speech-to-text (hi-IN or en-IN)            apps/web/src/voice.ts
   ▼
list mode: phrases wait on screen until "done"          apps/web/src/screens/billing/Billing.tsx (handleVoice)
   ▼
normalise():  Devanagari → Latin, spellings → one form  packages/core/src/normalize.ts
   "half l doodh do maigee"
   ▼
parseCommand(): intent + item phrases                   packages/core/src/parser.ts
   ADD_TO_BILL [ {doodh, 0.5 l}, {maigee, 2} ]
   ▼
matchItem(): phrase → catalogue item (aliases, fuzzy)   packages/core/src/match.ts
   ▼
resolveQty(): spoken unit → item's unit, in thousandths packages/core/src/resolve.ts
   Doodh 500 (= 0.5 L), Maggi 2000 (= 2 pcs)
```

Nothing is guessed silently when it matters:
- An item name that fits several items shows a "kaun sa?" card. The choice is saved as a new alias, so next time it is understood.
- A big number with no unit on a kg / litre item ("500 doodh") asks "500 L, sahi hai?", because it almost always means 500 ml.
- Very large quantities, big discounts and price changes ask for confirmation.

## Spoken words the shopkeeper should know

| Say | Does |
|---|---|
| `do kilo atta, ek maggi, half litre doodh` | Adds items (pause anywhere; nothing is added until "done") |
| `done` · `डन` · `list done` · `likh lo` · `add karo` | Adds the waiting list to the bill |
| `galat` · `cancel` | Throws away the waiting list |
| `total` · `kitna hua` | Says the total |
| `bas` · `ho gaya` · `complete karo` | Adds the waiting list and goes to payment |
| `haan` / `nahi` | Answers a confirmation card |
| `Sharma ji ke khaate mein` | Bill on udhaar to that customer |
| `Sharma ji ne 500 diye` | Khata payment received |
| `atta kitna bacha` | Stock check |
| `aaj kitna bika` | Today's sales |

List mode can be switched off on the billing screen; then every phrase is added as soon as it is heard.

## Teaching it a new word

1. **Find out what Chrome actually wrote.** It is shown on the billing screen under "you". In Hindi mode English words often arrive in Devanagari (`डन`, `हाफ`, `एमएल`).
2. **See what the parser makes of it:**
   ```bash
   npx tsx -e "import {parseCommand} from './packages/core/src'; console.log(JSON.stringify(parseCommand('हाफ लीटर दूध'), null, 1))"
   ```
   `normalized` shows the Latin form the rules see. A word the parser doesn't know stays as its raw transliteration (before the fix, `हाफ` showed up as `haaph`) and ends up inside the item name.
3. **Add the rule in the right place:**

   | Kind of word | Where |
   |---|---|
   | Another spelling of a word the parser already knows (`haaph` = `half`) | `SPELLINGS` in `normalize.ts` |
   | A unit or phrase that needs a pattern (`m l` → `ml`) | `PHRASES` in `normalize.ts` |
   | A number word or fraction (`dhai`, `paune`) | `numbers.ts` |
   | A unit word (`peti`, `katta`) | `UNIT_WORDS` in `parser.ts` |
   | A command word (total, complete, haan, nahi) | the `RE` patterns in `parser.ts` |
   | A "list done" / "cancel list" word | `LIST_DONE` / `LIST_CANCEL` in `parser.ts` |
   | Another name for one shop's item | not code: the shopkeeper adds it in Items, or picks it once from the "kaun sa?" card |

4. **Add a test** in `packages/core/test/core.test.ts`, or a sentence to `packages/core/test/voice-corpus/*.jsonl` (one JSON per line: `text`, expected `intent`, expected `lines`). Run `npm test`. The corpus test prints every sentence that fails and the overall accuracy.

Watch for words that mean something else in Hindi. For example `मिली` is "ml" after a number but "received" elsewhere, so it only counts as a unit right after a number.

## Known limits

- The voice corpus (about 70 sentences) was written by us, not recorded in shops. Grow it with real sentences from the pilot before trusting the accuracy number.
- In Chrome, speech recognition may be processed by Google's servers. This is stated on the sign-in screen.
