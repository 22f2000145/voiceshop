import { squash } from './normalize';

// Hindi and English number words. Keys are compared after squash().
const RAW: Array<[number, string[]]> = [
  [0, ['zero', 'shunya', 'sifar']],
  [1, ['ek', 'one', 'ik', 'aek']],
  [2, ['do', 'two', 'doh']],
  [3, ['teen', 'three', 'tin']],
  [4, ['char', 'chaar', 'four', 'chār']],
  [5, ['paanch', 'panch', 'five', 'paach', 'pach']],
  [6, ['chhah', 'chhe', 'che', 'chah', 'six', 'chhai', 'chheh']],
  [7, ['saat', 'seven']],
  [8, ['aath', 'eight', 'aat']],
  [9, ['nau', 'nine']],
  [10, ['das', 'ten', 'dus']],
  [11, ['gyarah', 'gyara', 'eleven', 'igyarah']],
  [12, ['barah', 'bara', 'twelve', 'baarah']],
  [13, ['terah', 'tera', 'thirteen']],
  [14, ['chaudah', 'chauda', 'fourteen']],
  [15, ['pandrah', 'pandra', 'fifteen', 'pandhrah']],
  [16, ['solah', 'sola', 'sixteen']],
  [17, ['satrah', 'satra', 'seventeen']],
  [18, ['atharah', 'athara', 'eighteen', 'attharah']],
  [19, ['unnis', 'unees', 'nineteen']],
  [20, ['bees', 'bis', 'twenty']],
  [21, ['ikkis', 'ikkees']], [22, ['bais', 'baees', 'baaees']], [23, ['teis', 'teyis', 'teees']],
  [24, ['chaubis', 'chaubees']], [25, ['pachis', 'pachchees', 'pachees', 'pachchis']],
  [26, ['chhabbis', 'chhabbees']], [27, ['sattais', 'sattaees']], [28, ['atthais', 'atthaees', 'athaees']],
  [29, ['untis', 'unatees']], [30, ['tees', 'thirty', 'tis']], [31, ['ikattis', 'iktees']],
  [32, ['battis', 'battees']], [33, ['taintis', 'taitees']], [34, ['chautis', 'chauntees']],
  [35, ['paintis', 'paintees']], [36, ['chhattis', 'chhattees']], [37, ['saintis', 'saintees']],
  [38, ['artis', 'adtees', 'artees']], [39, ['untalis', 'unchaalees']], [40, ['chalis', 'chaalees', 'forty']],
  [41, ['iktalis', 'iktaalees']], [42, ['bayalis', 'bayaalees']], [43, ['taitalis', 'taintaalees']],
  [44, ['chavalis', 'chavaalees', 'chauvalis']], [45, ['paintalis', 'paintaalees']],
  [46, ['chhiyalis', 'chhiyaalees']], [47, ['saintalis', 'saintaalees']], [48, ['adtalis', 'artaalees']],
  [49, ['unchas', 'unchaas']], [50, ['pachas', 'pachaas', 'fifty']], [51, ['ikyavan', 'ikyaavan']],
  [52, ['bavan', 'baavan']], [53, ['tirpan', 'tirepan']], [54, ['chauvan', 'chauvan']],
  [55, ['pachpan']], [56, ['chhappan']], [57, ['sattavan', 'sattaavan']], [58, ['atthavan', 'atthaavan']],
  [59, ['unsath', 'unsaath']], [60, ['saath', 'sixty']], [61, ['iksath', 'iksaath']],
  [62, ['basath', 'baasath']], [63, ['tirsath', 'tiresath']], [64, ['chausath', 'chaunsath']],
  [65, ['painsath']], [66, ['chhiyasath', 'chhiyaasath']], [67, ['sadsath', 'sarsath']],
  [68, ['adsath', 'arsath']], [69, ['unhattar']], [70, ['sattar', 'seventy']], [71, ['ikhattar']],
  [72, ['bahattar']], [73, ['tihattar']], [74, ['chauhattar']], [75, ['pachhattar']],
  [76, ['chhihattar']], [77, ['satattar', 'sathattar']], [78, ['athattar']], [79, ['unasi', 'unaasi']],
  [80, ['assi', 'eighty']], [81, ['ikyasi', 'ikyaasi']], [82, ['bayasi', 'bayaasi']], [83, ['tirasi', 'tiraasi']],
  [84, ['chaurasi', 'chauraasi']], [85, ['pachasi', 'pachaasi']], [86, ['chhiyasi', 'chhiyaasi']],
  [87, ['sattasi', 'sattaasi']], [88, ['athasi', 'athaasi']], [89, ['navasi', 'nawasi']],
  [90, ['nabbe', 'ninety']], [91, ['ikyanve']], [92, ['banve', 'baanve']], [93, ['tiranve']],
  [94, ['chauranve']], [95, ['pachanve']], [96, ['chhiyanve']], [97, ['sattanve']], [98, ['atthanve']],
  [99, ['ninyanve', 'ninyaanve']],
];

const WORDS = new Map<string, number>();
for (const [n, ws] of RAW) for (const w of ws) WORDS.set(squash(w), n);

const MULTIPLIERS = new Map<string, number>([
  ['sau', 100], ['hundred', 100],
  ['hajar', 1000], ['hazar', 1000], ['thousand', 1000],
  ['lakh', 100000], ['lac', 100000], ['lakhs', 100000],
]);

/** Fractions that stand alone: aadha = 0.5, pav = 0.25, dedh = 1.5, dhai = 2.5. Value in thousandths. */
const STANDALONE_FRACTIONS = new Map<string, number>([
  ['adha', 500], ['adhi', 500], ['half', 500],
  ['pav', 250], ['pao', 250], ['quarter', 250],
  ['ded', 1500], ['dedh', 1500],
  ['dhai', 2500], ['dhaai', 2500], ['adhai', 2500],
]);
/** Prefix modifiers: sawa X = X + ¼, saadhe X = X + ½, paune X = X − ¼. */
const PREFIX_FRACTIONS = new Map<string, number>([
  ['sava', 250], ['sawa', 250],
  ['sade', 500], ['sadhe', 500], ['saade', 500],
  ['paune', -250], ['pone', -250], ['pune', -250],
]);

export interface NumberToken {
  /** value in thousandths (milli), so 1.5 = 1500 */
  milli: number;
  /** tokens consumed */
  length: number;
}

function digitToken(tok: string): number | null {
  if (/^\d{1,9}(\.\d{1,3})?$/.test(tok)) {
    const [w, f = ''] = tok.split('.');
    return Number(w) * 1000 + Number(f.padEnd(3, '0'));
  }
  return null;
}

function wordValue(tok: string): number | null {
  const d = digitToken(tok);
  if (d !== null) return d;
  const k = squash(tok);
  const v = WORDS.get(k);
  return v === undefined ? null : v * 1000;
}

/** Try to read a number starting at tokens[i]. Handles "do sau pachaas", "saadhe teen", "dedh", "2.5". */
export function readNumber(tokens: string[], i: number): NumberToken | null {
  const first = tokens[i];
  if (first === undefined) return null;
  const k = squash(first);

  const pre = PREFIX_FRACTIONS.get(k);
  if (pre !== undefined) {
    const inner = readNumber(tokens, i + 1);
    if (!inner) return { milli: 1000 + pre, length: 1 }; // "sawa kilo" = 1.25
    const scale = inner.milli >= 1000 * 100000 ? 100000 : inner.milli >= 1000 * 1000 ? 1000 : inner.milli >= 1000 * 100 ? 100 : 1;
    return { milli: inner.milli + pre * scale, length: inner.length + 1 };
  }

  const frac = STANDALONE_FRACTIONS.get(k);
  if (frac !== undefined) {
    // "dhai sau" = 250, "dedh hazaar" = 1500
    const mult = tokens[i + 1] ? MULTIPLIERS.get(squash(tokens[i + 1]!)) : undefined;
    if (mult) return { milli: frac * mult, length: 2 };
    return { milli: frac, length: 1 };
  }

  let total = 0;
  let current = 0;
  let used = 0;
  let any = false;
  for (let j = i; j < tokens.length; j++) {
    const t = tokens[j]!;
    const v = wordValue(t);
    const m = MULTIPLIERS.get(squash(t));
    if (v !== null) {
      if (current !== 0) {
        // two plain numbers in a row ("do teen") — stop; the second starts a new quantity
        break;
      }
      current += v;
      any = true;
      used = j - i + 1;
    } else if (m !== undefined && any) {
      total += (current || 1000) * m;
      current = 0;
      used = j - i + 1;
    } else if (m !== undefined && !any && (m === 100 || m === 1000)) {
      // bare "sau" = 100
      total += 1000 * m;
      any = true;
      used = j - i + 1;
    } else break;
  }
  if (!any) return null;
  return { milli: total + current, length: used };
}

export function isNumberWord(tok: string): boolean {
  const k = squash(tok);
  return (
    digitToken(tok) !== null || WORDS.has(k) || STANDALONE_FRACTIONS.has(k) || PREFIX_FRACTIONS.has(k) || MULTIPLIERS.has(k)
  );
}
