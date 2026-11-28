// Shared helpers for the browser tests: fake microphone/speaker, fast API seeding, and a signed-in owner.
import { test as base, expect, type APIRequestContext, type Page } from '@playwright/test';
import { randomInt } from 'node:crypto';

export const CONTROL = 'http://127.0.0.1:4174';
export const PIN = '4826';

const used = new Set<string>();
export function newPhone(): string {
  for (;;) {
    const p = `9${String(randomInt(0, 1_000_000_000)).padStart(9, '0')}`;
    if (!used.has(p)) return used.add(p), p;
  }
}

export async function control(path: string, body?: unknown) {
  const r = await fetch(`${CONTROL}${path}`, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) });
  return r.json();
}
export const otpFor = async (phone: string): Promise<string> => (await control(`/otp?phone=${phone}`)).code;

/**
 * Replaces Chrome's speech recognition and synthesis with in-page fakes:
 *   window.__mic.say(text)        a finished phrase (as Chrome delivers it after a pause)
 *   window.__mic.interim(text)    words heard so far, not final yet
 *   window.__mic.end()            the browser ends the session (silence); the app restarts it
 *   window.__mic.active           a recognition session is running
 *   window.__spoken               every reply the app spoke aloud
 */
export const fakeSpeech = () => {
  const w = window as any;
  const mic = { rec: null as any, active: false, starts: 0, langs: [] as string[] };
  class FakeRecognition {
    lang = ''; continuous = false; interimResults = false; maxAlternatives = 1;
    onresult: any = null; onerror: any = null; onend: any = null;
    start() { mic.rec = this; mic.active = true; mic.starts++; mic.langs.push(this.lang); }
    stop() { if (mic.rec === this) { mic.active = false; setTimeout(() => this.onend?.(), 10); } }
    abort() { this.stop(); }
  }
  const result = (alts: string[], isFinal: boolean) => {
    const r: any = alts.map((t) => ({ transcript: t, confidence: 0.9 }));
    r.isFinal = isFinal;
    return r;
  };
  w.SpeechRecognition = FakeRecognition;
  w.webkitSpeechRecognition = FakeRecognition;
  w.__mic = {
    get active() { return mic.active; },
    get starts() { return mic.starts; },
    get langs() { return mic.langs; },
    say(text: string | string[]) {
      const alts = Array.isArray(text) ? text : [text];
      mic.rec?.onresult?.({ resultIndex: 0, results: [result(alts, true)] });
    },
    interim(text: string) { mic.rec?.onresult?.({ resultIndex: 0, results: [result([text], false)] }); },
    end() { const r = mic.rec; mic.active = false; r?.onend?.(); },
    deny() { mic.rec?.onerror?.({ error: 'not-allowed' }); },
  };
  w.__spoken = [] as string[];
  const synth = {
    speak(u: any) { w.__spoken.push(u.text); w.__spokeAt = Date.now(); setTimeout(() => { w.__spokeAt = Date.now(); u.onend?.(); }, 0); },
    cancel() {}, pause() {}, resume() {}, getVoices: () => [], speaking: false, pending: false,
    addEventListener() {}, removeEventListener() {},
  };
  Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true });
};

/** Logs a phone in through the API using the browser context's cookie jar, so the page starts signed in. */
export class Seed {
  token = '';
  shopId = '';
  constructor(public req: APIRequestContext, public phone = newPhone()) {}

  async call<T = any>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const r = await this.req.fetch(`/v1${path}`, {
      method, data: body, headers: { authorization: `Bearer ${this.token}`, ...headers },
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok()) throw new Error(`${method} ${path} → ${r.status()} ${JSON.stringify(j)}`);
    return j as T;
  }

  async login(isOwner = true) {
    for (let attempt = 0; ; attempt++) {
      await control('/skip-resend-wait');
      const r = await this.req.post('/v1/auth/otp/request', { data: { phone: this.phone } });
      if (r.status() === 429 && attempt < 5) continue;
      expect(r.status(), await r.text()).toBe(200);
      break;
    }
    const code = await otpFor(this.phone);
    const v = await this.req.post('/v1/auth/otp/verify', { data: { phone: this.phone, code, device_label: 'e2e', is_owner: isOwner } });
    expect(v.status(), await v.text()).toBe(200);
    const j = await v.json();
    this.token = j.access_token;
    return j;
  }

  async refresh(shopId: string | null) {
    const r = await this.req.post('/v1/auth/token/refresh', { data: { shop_id: shopId }, headers: { 'x-vs-csrf': '1', origin: 'http://localhost:4173' } });
    expect(r.status(), await r.text()).toBe(200);
    const j = await r.json();
    this.token = j.access_token;
    if (shopId) this.shopId = shopId;
    return j;
  }

  async ownerWithShop(opts: { name?: string; start?: 'empty' | 'example'; upi?: string | null; settings?: Record<string, unknown> } = {}) {
    await this.login(true);
    await this.call('POST', '/auth/pin', { pin: PIN });
    const s = await this.call('POST', '/shops', { name: opts.name ?? 'Sharma Kirana', upi_vpa: opts.upi === undefined ? 'sharma@okaxis' : opts.upi, start: opts.start ?? 'empty' });
    this.shopId = s.shop.id;
    await this.refresh(this.shopId);
    if (opts.settings) await this.call('PATCH', '/shops/current', { settings: opts.settings });
    return this;
  }

  async item(name: string, unit: 'pcs' | 'kg' | 'l', rupees: number, extra: Record<string, unknown> = {}) {
    const r = await this.call('POST', '/items', { name, unit, price_paise: Math.round(rupees * 100), ...extra });
    return r.item as { id: string; name: string; version: number };
  }

  async stockIn(itemId: string, qtyMilli: number, unitCostPaise?: number) {
    return this.call('POST', '/stock/in', { client_id: crypto.randomUUID(), lines: [{ item_id: itemId, qty_milli: qtyMilli, ...(unitCostPaise ? { unit_cost_paise: unitCostPaise } : {}) }] });
  }

  async customer(name: string, extra: Record<string, unknown> = {}) {
    const r = await this.call('POST', '/customers', { name, ...extra });
    return r.customer as { id: string; name: string };
  }

  async approval(pin = PIN): Promise<string> {
    return (await this.call('POST', '/auth/approve', { pin })).approval_token;
  }
}

/** A typical small kirana: loose atta/chawal/sugar by kg, oil and milk by litre, packets by piece. */
export async function kirana(s: Seed) {
  const atta = await s.item('Atta', 'kg', 45, { aliases: ['aata', 'आटा'] });
  const chawal = await s.item('Chawal', 'kg', 60, { aliases: ['rice', 'चावल'] });
  const cheeni = await s.item('Cheeni', 'kg', 44, { aliases: ['sugar', 'chini', 'चीनी'] });
  const doodh = await s.item('Doodh', 'l', 56, { aliases: ['milk', 'दूध'] });
  const tel = await s.item('Sarson Tel', 'l', 180, { aliases: ['tel', 'oil', 'तेल'] });
  const maggi = await s.item('Maggi', 'pcs', 14, { aliases: ['मैगी'] });
  const surf = await s.item('Surf Excel', 'pcs', 120, { aliases: ['surf', 'सर्फ'] });
  for (const it of [atta, chawal, cheeni, doodh, tel]) await s.stockIn(it.id, 50_000, 3000);
  for (const it of [maggi, surf]) await s.stockIn(it.id, 100_000, 1000);
  return { atta, chawal, cheeni, doodh, tel, maggi, surf };
}

type Fixtures = { seed: Seed; app: Page };

export const test = base.extend<Fixtures>({
  page: async ({ page }, use) => {
    await page.addInitScript(fakeSpeech);
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => {
      // CSP violations and React errors show up here; the app must have none
      if (m.type() !== 'error') return;
      if (/Failed to load resource: the server responded with a status of (4\d\d|503)/.test(m.text())) return; // handled API refusals
      if (m.text().includes('https://example.com/')) return; // the CSP test's own blocked script
      errors.push(m.text());
    });
    await use(page);
    expect(errors, 'browser errors').toEqual([]);
  },
  seed: async ({ page }, use) => {
    await use(new Seed(page.context().request));
  },
  /** Owner with a kirana shop, signed in, on the Bill tab. */
  app: async ({ page, seed }, use) => {
    await seed.ownerWithShop();
    await kirana(seed);
    await openApp(page, seed);
    await use(page);
  },
});
export { expect };

// ---------- page helpers ----------

/** Open the app as a returning user of the seeded shop (the browser remembers the last shop). */
export async function openApp(page: Page, seed: Seed) {
  await page.addInitScript((id) => localStorage.getItem('vs.shop') || localStorage.setItem('vs.shop', id), seed.shopId);
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
}

export async function typeCommand(page: Page, text: string) {
  const box = page.getByLabel('Type a command');
  await box.fill(text);
  await box.press('Enter');
}

export async function enterPin(page: Page, pin = PIN) {
  const dialog = page.getByRole('dialog').last(); // the PIN pad opens on top of whatever asked for it
  await expect(dialog).toBeVisible();
  for (const d of pin) await dialog.getByRole('button', { name: d, exact: true }).click();
  await dialog.getByRole('button', { name: 'OK' }).click();
}

export async function tab(page: Page, name: 'Bill' | 'Saman' | 'Khata' | 'Stock' | 'Hisaab' | 'More') {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name }).click();
}

export const billLines = (page: Page) => page.getByRole('region', { name: 'Current bill' }).locator('.line');
export const total = (page: Page) => page.locator('.total-bar .total');
export const chat = (page: Page) => page.getByRole('log', { name: 'Baatcheet' });

export async function mic(page: Page) {
  return {
    start: async () => {
      await page.getByRole('button', { name: 'Start listening' }).click();
      await expect.poll(() => page.evaluate(() => (window as any).__mic.active)).toBe(true);
    },
    stop: () => page.getByRole('button', { name: 'Stop listening' }).click(),
    // the app ignores the mic for 300 ms after its own reply (the mic would hear the speaker), like a person would wait
    say: async (text: string | string[]) => {
      await page.waitForFunction(() => Date.now() - ((window as any).__spokeAt ?? 0) > 400);
      await page.evaluate((t) => (window as any).__mic.say(t), text);
    },
    interim: (text: string) => page.evaluate((t) => (window as any).__mic.interim(t), text),
    end: () => page.evaluate(() => (window as any).__mic.end()),
    spoken: () => page.evaluate(() => (window as any).__spoken as string[]),
  };
}
