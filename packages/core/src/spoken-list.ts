// Helpers that keep every spoken item: classify phrases, join phrases heard with pauses, choose between transcripts.
import { matchItem, type CatalogueEntry, type MatchCandidate } from './match';
import { normalise } from './normalize';
import { isNumberWord } from './numbers';
import { parseCommand, parseItemPhrases, type ItemPhrase } from './parser';

export type PhraseMatch = { kind: 'ok'; id: string } | { kind: 'choose'; candidates: MatchCandidate[] } | { kind: 'unknown' };

export function matchPhrase(p: ItemPhrase, cat: CatalogueEntry[]): PhraseMatch {
  const m = matchItem(p.query, cat);
  if (m.best && !m.ambiguous) return { kind: 'ok', id: m.best.id };
  return m.candidates.length ? { kind: 'choose', candidates: m.candidates } : { kind: 'unknown' };
}

/** True when the rules are out of their depth (nothing close, or several items run together): worth asking the AI. */
export function isUnclear(p: ItemPhrase, cat: CatalogueEntry[]): boolean {
  const top = matchItem(p.query, cat).candidates[0];
  return !top || top.score < 0.75 || (p.query.split(' ').length >= 4 && top.score < 0.9);
}

/**
 * Join phrases heard with pauses between them. "500 ml" + "doodh" is one item (joined with a space);
 * "atta" + "maggi" are two (joined with a comma) unless together they name one item ("sarson" + "tel").
 */
export function joinHeard(parts: string[], cat: CatalogueEntry[]): string {
  let out = '';
  for (const part of parts) {
    if (!out) {
      out = part;
      continue;
    }
    const prev = parseItemPhrases(normalise(out).split(',').pop()!.trim()).pop();
    const nextText = normalise(part);
    const next = parseItemPhrases(nextText)[0];
    let sep = ' ';
    if (prev && !next) {
      // only a quantity ("500 ml"): it finishes the item before it ("atta" + "do kilo") only when that item has
      // no quantity yet; otherwise it starts the next item ("do kilo atta" + "500 ml" + "doodh")
      if (prev.qty.milli !== undefined || prev.qty.amountPaise !== undefined) sep = ', ';
    } else if (prev && next) {
      const startsWithNumber = isNumberWord(nextText.split(' ')[0] ?? '');
      const together = matchItem(`${prev.query} ${next.query}`, cat).candidates[0];
      const oneItem = !startsWithNumber && !!together && together.score >= 0.95;
      if (!oneItem) sep = ', ';
    }
    out += sep + part;
  }
  return out;
}

/**
 * The recogniser offers several transcripts. Prefer the one whose item names fit the catalogue best,
 * but never one that changes a quantity or turns items into a command.
 */
export function pickTranscript(alts: string[], cat: CatalogueEntry[]): string {
  const read = (t: string) => {
    const { commands } = parseCommand(t);
    const only = commands.length === 1 && commands[0]!.intent === 'ADD_TO_BILL' ? commands[0]!.items : null;
    if (!only) return null;
    const score = only.reduce((s, p) => s + { ok: 1, choose: 0.4, unknown: 0 }[matchPhrase(p, cat).kind], 0) / only.length;
    return { score, qty: only.map((p) => JSON.stringify(p.qty)).join('|') };
  };
  const first = alts[0] ?? '';
  const base = read(first);
  if (!base || base.score === 1) return first;
  let best = first;
  let bestScore = base.score;
  for (const t of alts.slice(1)) {
    const r = read(t);
    if (r && r.qty === base.qty && r.score > bestScore) {
      best = t;
      bestScore = r.score;
    }
  }
  return best;
}
