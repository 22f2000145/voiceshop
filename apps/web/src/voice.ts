// Browser speech: Web Speech API recognition (hi-IN / en-IN) and speech synthesis.
// Audio never leaves the browser's speech engine through our code, and we never store it.
// Note: Chrome's recognizer may use Google's servers; this is disclosed in the privacy notice.

type Rec = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((e: any) => void) | null;
  onerror: ((e: any) => void) | null;
  onend: (() => void) | null;
};

export function speechSupported(): boolean {
  return typeof window !== 'undefined' && !!((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition);
}

export interface Listener {
  stop(): void;
}

let speaking = false;
let current: SpeechSynthesisUtterance | null = null;
let speakTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Continuous listening: each finished phrase (after a pause) is passed to onPhrase.
 * Input heard while our own reply is being spoken is ignored (the mic would hear the speaker).
 */
export function listen(opts: {
  lang: string;
  /** transcripts for one phrase, best first */
  onPhrase: (alternatives: string[]) => void;
  onInterim?: (text: string) => void;
  onState?: (on: boolean) => void;
  /** after stop(): the last phrase has been delivered */
  onStopped?: () => void;
  onError?: (msg: string) => void;
}): Listener {
  const Ctor = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
  let stopped = false;
  let rec: Rec | null = null;
  let pendingText = '';
  let done = false;
  const finish = () => {
    if (done) return;
    if (pendingText && !speaking) opts.onPhrase([pendingText]);
    done = true;
    opts.onInterim?.('');
    opts.onState?.(false);
    opts.onStopped?.();
  };
  const start = () => {
    rec = new Ctor() as Rec;
    rec.lang = opts.lang;
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 3;
    rec.onresult = (e: any) => {
      if (done) return;
      let live = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        const alts = Array.from({ length: r.length ?? 1 }, (_, k) => String(r[k]?.transcript ?? '').trim().slice(0, 500)).filter(Boolean);
        if (!alts.length || speaking) continue;
        if (r.isFinal) opts.onPhrase(alts);
        else live += `${alts[0]} `;
      }
      pendingText = live.trim();
      opts.onInterim?.(pendingText);
    };
    rec.onerror = (e: any) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        stopped = true;
        opts.onError?.('Mic ki permission nahi mili.');
      } else if (e.error !== 'no-speech' && e.error !== 'aborted') opts.onError?.(`Mic error: ${String(e.error).slice(0, 40)}`);
    };
    rec.onend = () => {
      // a session can end before its last words became final: keep them instead of losing the item
      if (pendingText) {
        const t = pendingText;
        pendingText = '';
        opts.onInterim?.('');
        if (!done && !speaking) opts.onPhrase([t]);
      }
      // browsers end sessions after silence; restart while the user wants to listen
      if (!stopped) setTimeout(() => !stopped && start(), 100);
      else finish();
    };
    try {
      rec.start();
      opts.onState?.(true);
    } catch {
      /* already started */
    }
  };
  start();
  return {
    stop() {
      stopped = true;
      rec?.stop();
      setTimeout(finish, 1500); // normally onend comes first
    },
  };
}

export function speak(text: string, lang = 'hi-IN', rate = 1) {
  if (!('speechSynthesis' in window)) return;
  window.speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = lang;
  u.rate = rate;
  speaking = true;
  // Chrome sometimes never fires onend; without this limit the mic would stay deaf
  const over = () => {
    clearTimeout(speakTimer);
    speakTimer = setTimeout(() => (speaking = false), 300);
  };
  clearTimeout(speakTimer);
  speakTimer = setTimeout(over, 2000 + text.length * 120);
  u.onend = u.onerror = () => {
    if (current === u) over();
  };
  current = u;
  window.speechSynthesis.speak(u);
}
