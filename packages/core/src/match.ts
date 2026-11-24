import { editDistance, squash } from './normalize';

export interface CatalogueEntry {
  id: string;
  name: string;
  aliases?: string[];
  /** recent sales count; small boost for frequently sold items */
  popularity?: number;
}

export interface MatchCandidate {
  id: string;
  name: string;
  score: number;
}

export interface MatchResult {
  best?: MatchCandidate;
  candidates: MatchCandidate[];
  /** true when the user should be asked to pick */
  ambiguous: boolean;
}

// Catalogue names are compared for every spoken phrase; normalising them once keeps big shops fast.
const keys = new Map<string, string>();
function key(name: string): string {
  let k = keys.get(name);
  if (k === undefined) {
    if (keys.size > 50_000) keys.clear();
    keys.set(name, (k = squash(name)));
  }
  return k;
}

function tokenMatch(q: string, k: string): boolean {
  if (q === k) return true;
  if (q.length < 4 || k.length < 4) return false;
  return editDistance(q, k, 1) <= 1;
}

function scoreKey(query: string, name: string): number {
  if (!query || !name) return 0;
  if (query === name) return 1;
  const qt = query.split(' ');
  const kt = name.split(' ');
  const qInK = qt.every((t) => kt.some((k) => tokenMatch(t, k)));
  const kInQ = kt.every((k) => qt.some((t) => tokenMatch(t, k)));
  if (qInK && kInQ) return 0.95;
  if (qInK) return 0.8 + 0.1 * (qt.length / kt.length);
  if (kInQ) return 0.75 + 0.1 * (kt.length / qt.length);
  const maxLen = Math.max(query.length, name.length);
  const d = editDistance(query.replace(/ /g, ''), name.replace(/ /g, ''), Math.ceil(maxLen * 0.34));
  const ratio = 1 - d / maxLen;
  return ratio >= 0.7 ? 0.5 + (ratio - 0.7) : 0;
}

/** Match a spoken item phrase against the shop's catalogue. */
export function matchItem(query: string, catalogue: CatalogueEntry[], limit = 6): MatchResult {
  const q = squash(query);
  const scored: MatchCandidate[] = [];
  for (const e of catalogue) {
    let best = scoreKey(q, key(e.name));
    for (const a of e.aliases ?? []) best = Math.max(best, scoreKey(q, key(a)));
    if (best <= 0) continue;
    const boost = e.popularity ? Math.min(0.03, Math.log10(1 + e.popularity) * 0.01) : 0;
    scored.push({ id: e.id, name: e.name, score: Math.min(1, best + boost) });
  }
  scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const candidates = scored.slice(0, limit);
  const [first, second] = candidates;
  if (!first || first.score < 0.55) return { candidates, ambiguous: candidates.length > 0 };
  // an exact name beats a one-letter near miss ("dalia" / "dalda"); two exact names still ask
  const ambiguous = !!second && first.score - second.score < 0.06 && !(first.score === 1 && second.score < 1);
  return { best: first, candidates, ambiguous };
}

/** Customer lookup by name or nickname ("sharma", "sharma ji", "pappu"). */
export function matchCustomer(
  query: string,
  customers: Array<{ id: string; name: string; nickname?: string | null }>,
): MatchResult {
  const cleaned = query.replace(/\b(ji|jee|bhai|bhaiya|aunty|uncle|sir|madam|didi|sahab|saab)\b/gi, ' ');
  return matchItem(
    cleaned,
    customers.map((c) => ({
      id: c.id,
      name: c.name,
      aliases: [c.name.replace(/\b(ji|jee)\b/gi, ' '), ...(c.nickname ? [c.nickname] : [])],
    })),
  );
}
