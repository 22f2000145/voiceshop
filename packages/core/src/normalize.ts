// Text normalisation for voice transcripts: Devanagari → Latin, lower case, units split,
// and a "squash" key so spelling variants (aata / atta / आटा) compare equal.

const VOWELS: Record<string, string> = {
  'अ': 'a', 'आ': 'aa', 'इ': 'i', 'ई': 'ee', 'उ': 'u', 'ऊ': 'oo', 'ऋ': 'ri',
  'ए': 'e', 'ऐ': 'ai', 'ओ': 'o', 'औ': 'au', 'ऑ': 'o', 'ऍ': 'e',
};
const MATRAS: Record<string, string> = {
  'ा': 'aa', 'ि': 'i', 'ी': 'ee', 'ु': 'u', 'ू': 'oo', 'ृ': 'ri',
  'े': 'e', 'ै': 'ai', 'ो': 'o', 'ौ': 'au', 'ॉ': 'o', 'ॅ': 'e',
};
const CONSONANTS: Record<string, string> = {
  'क': 'k', 'ख': 'kh', 'ग': 'g', 'घ': 'gh', 'ङ': 'n',
  'च': 'ch', 'छ': 'chh', 'ज': 'j', 'झ': 'jh', 'ञ': 'n',
  'ट': 't', 'ठ': 'th', 'ड': 'd', 'ढ': 'dh', 'ण': 'n',
  'त': 't', 'थ': 'th', 'द': 'd', 'ध': 'dh', 'न': 'n',
  'प': 'p', 'फ': 'ph', 'ब': 'b', 'भ': 'bh', 'म': 'm',
  'य': 'y', 'र': 'r', 'ल': 'l', 'व': 'v', 'श': 'sh', 'ष': 'sh', 'स': 's', 'ह': 'h',
  'क़': 'q', 'ख़': 'kh', 'ग़': 'g', 'ज़': 'z', 'ड़': 'd', 'ढ़': 'dh', 'फ़': 'f', 'य़': 'y',
};
const NUKTA = '़';
const VIRAMA = '्';
const NASAL = new Set(['ँ', 'ं']);
const DIGITS: Record<string, string> = {
  '०': '0', '१': '1', '२': '2', '३': '3', '४': '4', '५': '5', '६': '6', '७': '7', '८': '8', '९': '9',
};

/** Transliterate Devanagari to a Hinglish-style Latin spelling. Non-Devanagari passes through. */
export function devanagariToLatin(input: string): string {
  const chars = Array.from(input.normalize('NFC'));
  let out = '';
  for (let i = 0; i < chars.length; i++) {
    let c = chars[i]!;
    if (chars[i + 1] === NUKTA && CONSONANTS[c + NUKTA]) {
      c = c + NUKTA;
      i++;
    }
    if (DIGITS[c]) out += DIGITS[c];
    else if (VOWELS[c]) out += VOWELS[c];
    else if (CONSONANTS[c]) {
      out += CONSONANTS[c];
      const next = chars[i + 1];
      if (next === VIRAMA) i++;
      else if (next && MATRAS[next]) {
        out += MATRAS[next];
        i++;
      } else {
        // inherent 'a', dropped at the end of a word (schwa deletion)
        const isWordEnd = !next || !isDevanagariLetter(next) && !NASAL.has(next);
        if (!isWordEnd) out += 'a';
      }
    } else if (NASAL.has(c)) out += 'n';
    else if (c === 'ः') out += 'h';
    else if (c === '।' || c === '॥') out += '.';
    else out += c;
  }
  return out;
}

function isDevanagariLetter(c: string): boolean {
  return !!(VOWELS[c] || CONSONANTS[c] || MATRAS[c] || c === VIRAMA || c === NUKTA);
}

const PHRASES: Array<[RegExp, string]> = [
  [/₹\s*/g, ' rs '],
  [/%/g, ' percent '],
  [/\brupaye\b|\brupaiye\b|\brupee?s?\b|\brupay\b|\brs\.?\b|\brupiya\b|\brupaya\b|\brupe\b/g, ' rs '],
  [/\bkilo\s*gram\b|\bkilogram\b|\bkg\b|\bkeji\b|\bkg\.\b|\bkilo\b|\bkgs\b/g, ' kg '],
  [/\bgram\b|\bgrams\b|\bgm\b|\bgms\b|\bgraam\b/g, ' g '],
  [/\blitre\b|\bliter\b|\bltr\b|\blitar\b|\bleetar\b|\bl\b/g, ' l '],
  // ml: English, plus how Hindi speech-to-text writes it (एमएल → "emael", एम एल → "m l", मिलीलीटर → "mileeleetar")
  [/\bml\b|\bm\s+l\b|\bem\s*a?e?\s*l\b|\bmil+[ie]*\s*l[ie]*t(?:a|e)?r(?:e|a)?\b|\bmilliliter\b|\bmillilitre\b/g, ' ml '],
  // "मिली लीटर" as two words: the litre word was already turned into "l" above
  [/\bmil+[ie]*\s+l\b/g, ' ml '],
  [/\bpiece\b|\bpieces\b|\bpcs\b|\bpc\b|\bpis\b|\bpees\b|\bnag\b|\bpeace\b/g, ' pcs '],
  [/\bphone\s*pe\b|\bgoogle\s*pay\b|\bg\s*pay\b|\bpay\s*tm\b|\byupiai\b|\byupi\b|\bu\s*p\s*i\b/g, ' upi '],
  [/\bkaish\b|\bkesh\b|\bnakad\b|\bnaqad\b/g, ' cash '],
  [/\bkar\s+do\b|\bkardo\b|\bkar\s+dijiye\b|\bkariye\b|\bkaro\b/g, ' karo '],
  [/\bcomplete\b|\bkamplit\b|\bkampleet\b|\bcomplit\b|\bkanpleet\b|\bkampleat\b/g, ' complete '],
];

/** Normalise a raw transcript into lower-case Latin tokens separated by single spaces. */
export function normalise(raw: string): string {
  let s = devanagariToLatin(raw).toLowerCase();
  s = s.replace(/[’'`]/g, '');
  // split glued numbers and units: "2kg" → "2 kg", "kg2" → "kg 2"
  s = s.replace(/(\d)([a-z₹%])/g, '$1 $2').replace(/([a-z₹%])(\d)/g, '$1 $2');
  // spoken decimals "1.5" stay; commas between digits are thousand separators
  s = s.replace(/(\d),(\d{2,3})\b/g, '$1$2');
  s = s.replace(/[,;!?।]/g, ' , ').replace(/\.(?!\d)/g, ' ');
  // squash Latin spellings of Devanagari-derived unit words before phrase rules
  s = s.split(/\s+/).map(latinSpelling).join(' ');
  for (const [re, rep] of PHRASES) s = s.replace(re, rep);
  // English "one and half kg" → "saadhe one", before "and" splits items. Not Hindi "do aur aadha": that is
  // usually two items ("maggi do aur aadha kilo chini"); Hindi speakers say "dhai" / "saadhe do" for 2.5.
  s = s.replace(/\b([a-z0-9]+)\s+(?:and|n)\s+(?:a\s+)?half\b/g, (m, n: string) => (isCountWord(n) ? `saadhe ${n}` : m));
  return s.replace(/[^a-z0-9., ]/g, ' ').replace(/\s+/g, ' ').trim();
}

const COUNT_WORDS = new Set([
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'ek', 'do', 'teen', 'tin', 'char', 'chaar', 'paanch', 'panch', 'chhe', 'che', 'saat', 'sat', 'aath', 'ath', 'nau', 'das',
]);
function isCountWord(t: string): boolean {
  return /^\d+$/.test(t) || COUNT_WORDS.has(t);
}

const SPELLINGS: Record<string, string> = {
  keejee: 'kg', kejee: 'kg', kejii: 'kg', keji: 'kg', kilow: 'kg', kiloo: 'kg', keelo: 'kg', kilo: 'kg',
  // English fractions as Hindi speech-to-text writes them: हाफ, हाफ़, क्वार्टर
  haaph: 'half', haph: 'half', haaf: 'half', haf: 'half', haaff: 'half', kvaartar: 'quarter', kvartar: 'quarter', kwaartar: 'quarter', quater: 'quarter',
  // English numbers and "and" as Hindi speech-to-text writes them: टू, फोर, फाइव, एंड
  too: 'two', van: 'one', phor: 'four', phaaiv: 'five', siks: 'six', sevan: 'seven', et: 'eight', naain: 'nine', end: 'and', aind: 'and',
  graam: 'g', graama: 'g', leetar: 'l', leetara: 'l', litar: 'l', peesa: 'pcs',
  kampleet: 'complete', kampleeta: 'complete', kanpleet: 'complete', kampleta: 'complete',
  yoopeeaaee: 'upi', yupeeaai: 'upi', yoopeeaai: 'upi', yupiaai: 'upi', yoopiai: 'upi',
  kaish: 'cash', kaisha: 'cash', kesh: 'cash', naqad: 'cash',
  rupaye: 'rs', rupaya: 'rs', rupaa: 'rs', rupe: 'rs', rupaye_: 'rs', roopaye: 'rs', roopay: 'rs', roopaya: 'rs',
};

function latinSpelling(tok: string): string {
  return SPELLINGS[tok] ?? tok;
}

/**
 * A comparison key that collapses common spelling variants:
 * aa→a, ee/ii→i, oo→u, w→v, ph→f, doubled letters → single, trailing 'h' after vowels dropped.
 */
export function squash(s: string): string {
  return normalise(s)
    .replace(/[^a-z0-9 ]/g, '')
    .replace(/aa/g, 'a')
    .replace(/ee|ii|ie\b/g, 'i')
    .replace(/oo|uu/g, 'u')
    .replace(/w/g, 'v')
    .replace(/ph/g, 'f')
    .replace(/z/g, 'j')
    .replace(/([a-z])\1+/g, '$1')
    .replace(/([aeiou])h\b/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Levenshtein distance, bounded for speed. */
export function editDistance(a: string, b: string, max = 4): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length]!;
}
