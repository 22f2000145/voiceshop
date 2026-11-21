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

/**
 * Continuous listening: each finished phrase (after a pause) is passed to onPhrase.
 * Input heard while our own reply is being spoken is ignored (the mic would hear the speaker).
 */
export function listen(opts: {
  lang: string;
  onPhrase: (text: string) => void;
  onInterim?: (text: string) => void;
  onState?: (on: boolean) => void;
  onError?: (msg: string) => void;
}): Listener {
  const Ctor = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
  let stopped = false;
  let rec: Rec | null = null;
  const start = () => {
    rec = new Ctor() as Rec;
    rec.lang = opts.lang;
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.onresult = (e: any) => {
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        const text = String(r[0]?.transcript ?? '').trim().slice(0, 300);
        if (!text || speaking) continue;
        if (r.isFinal) opts.onPhrase(text);
        else opts.onInterim?.(text);
      }
    };
    rec.onerror = (e: any) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        stopped = true;
        opts.onError?.('Mic ki permission nahi mili.');
      } else if (e.error !== 'no-speech' && e.error !== 'aborted') opts.onError?.(`Mic error: ${String(e.error).slice(0, 40)}`);
    };
    rec.onend = () => {
      // browsers end sessions after silence; restart while the user wants to listen
      if (!stopped) setTimeout(() => !stopped && start(), 200);
      else opts.onState?.(false);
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
  u.onend = u.onerror = () => {
    setTimeout(() => (speaking = false), 300);
  };
  window.speechSynthesis.speak(u);
}
