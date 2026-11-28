import { useEffect, useRef, useState, type ReactNode } from 'react';
import { formatPaise } from '@voiceshop/core';
import { api, newId } from './api';

export const rs = formatPaise;

export function Button(p: { children: ReactNode; onClick?: () => void; kind?: 'primary' | 'ghost' | 'danger'; disabled?: boolean; type?: 'button' | 'submit'; big?: boolean; label?: string }) {
  return (
    <button type={p.type ?? 'button'} className={`btn ${p.kind ?? 'primary'} ${p.big ? 'big' : ''}`} onClick={p.onClick} disabled={p.disabled} aria-label={p.label}>
      {p.children}
    </button>
  );
}

export function Modal(p: { title: string; children: ReactNode; onClose?: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('input, button')?.focus();
    const k = (e: KeyboardEvent) => e.key === 'Escape' && p.onClose?.();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);
  return (
    <div className="modal-bg" role="presentation" onClick={(e) => e.target === e.currentTarget && p.onClose?.()}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={p.title} ref={ref}>
        <h2>{p.title}</h2>
        {p.children}
      </div>
    </div>
  );
}

export function PinPad(p: { title: string; note?: string; onDone: (pin: string | null) => void; min?: number }) {
  const [pin, setPin] = useState('');
  const min = p.min ?? 4;
  const max = 6;
  const press = (d: string) => setPin((x) => (x.length < max ? x + d : x));
  // physical keyboard: digits, Backspace, Enter (the pad has no text input to type into)
  const pinRef = useRef(pin);
  pinRef.current = pin;
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (/^[0-9]$/.test(e.key)) { e.preventDefault(); press(e.key); }
      else if (e.key === 'Backspace') { e.preventDefault(); setPin((x) => x.slice(0, -1)); }
      else if (e.key === 'Enter') { e.preventDefault(); if (pinRef.current.length >= min) p.onDone(pinRef.current); }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [min, p.onDone]);
  return (
    <Modal title={p.title} onClose={() => p.onDone(null)}>
      {p.note && <p className="muted">{p.note}</p>}
      <div className="pin-dots" aria-live="polite" aria-label={`${pin.length} digits entered`}>
        {Array.from({ length: 6 }, (_, i) => <span key={i} className={i < pin.length ? 'on' : ''} />)}
      </div>
      <div className="pinpad">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => <button key={d} type="button" onClick={() => press(d)}>{d}</button>)}
        <button type="button" onClick={() => setPin((x) => x.slice(0, -1))} aria-label="Delete">⌫</button>
        <button type="button" onClick={() => press('0')}>0</button>
        <button type="button" className="ok" disabled={pin.length < min} onClick={() => p.onDone(pin)} aria-label="OK">✓</button>
      </div>
      <Button kind="ghost" onClick={() => p.onDone(null)}>Cancel</Button>
    </Modal>
  );
}

export function Field(p: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{p.label}</span>
      {p.children}
    </label>
  );
}

export function ErrorText({ error }: { error: unknown }) {
  if (!error) return null;
  let msg = error instanceof Error ? error.message : String(error);
  // validation errors: show what was wrong, not just "Some details are not valid."
  const issues = (error as { data?: { issues?: Array<{ message: string }> } }).data?.issues;
  if (Array.isArray(issues) && issues.length) msg = [...new Set(issues.map((i) => i.message))].join('. ');
  return <p className="error" role="alert">{msg}</p>;
}

/** Rupees text input → paise (no floats). */
export function toPaise(s: string): number | null {
  const m = /^\s*(\d{1,9})(?:\.(\d{1,2}))?\s*$/.exec(s);
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0') || 0);
}

export function qtyText(milli: number, unit: string) {
  if (unit === 'pcs') return `${milli / 1000}`;
  if (unit === 'kg') return milli < 1000 ? `${milli} g` : `${milli / 1000} kg`;
  return milli < 1000 ? `${milli} ml` : `${milli / 1000} L`;
}

/**
 * One action per tap. A second tap while the first is still running is ignored, and the same client_id is kept
 * until the action succeeds, so a retry after a network error is applied by the server only once.
 * `run(fn, onError)`: fn gets the client_id; a thrown error goes to onError (the id is then kept for the retry).
 */
export function useAction() {
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const id = useRef(newId());
  const run = async (fn: (clientId: string) => Promise<unknown>, onError: (e: unknown) => void = () => {}) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    onError(null);
    try {
      await fn(id.current);
      id.current = newId();
    } catch (e) {
      onError(e);
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return { run, busy };
}

export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [state, set] = useState<{ data?: T; error?: unknown; loading: boolean }>({ loading: true });
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    set((s) => ({ ...s, loading: true }));
    fn().then(
      (data) => live && set({ data, loading: false }),
      (error) => live && set({ error, loading: false }),
    );
    return () => {
      live = false;
    };
  }, [...deps, n]);
  return { ...state, reload: () => setN((x) => x + 1) };
}

/**
 * Opens WhatsApp with a message the server wrote, straight to the customer's chat when they have a number.
 * The shopkeeper still presses Send in WhatsApp. `refresh` re-fetches when e.g. the balance changes.
 */
export function WhatsAppButton(p: { path: string; label: string; refresh?: unknown; kind?: 'primary' | 'ghost' }) {
  const link = useAsync(() => api<{ url: string; has_phone: boolean; to_masked: string | null }>('GET', p.path), [p.path, p.refresh]);
  if (link.error) return null; // no permission / nothing due: just don't offer it
  const d = link.data;
  return (
    <a className={`btn ${p.kind ?? 'ghost'} ${d && !link.loading ? '' : 'disabled'}`} href={d?.url ?? '#'} target="_blank" rel="noopener noreferrer"
      aria-disabled={!d || link.loading} onClick={(e) => (!d || link.loading) && e.preventDefault()}
      title={d && !d.has_phone ? 'Number nahi hai, WhatsApp mein contact chunein' : undefined}>
      {p.label}{d?.to_masked ? ` (${d.to_masked.slice(-4)})` : ''}
    </a>
  );
}
