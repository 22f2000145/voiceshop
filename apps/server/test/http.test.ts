import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { caller, login, setupApp, type Ctx } from './helpers';

let c: Ctx;
beforeAll(async () => {
  c = await setupApp();
});
afterAll(async () => c.close());

describe('HTTP hardening', () => {
  it('health check exposes nothing', async () => {
    const r = await caller(c)('GET', '/v1/health');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true });
  });

  it('sets security headers', async () => {
    const r = await caller(c)('GET', '/v1/health');
    const csp = String(r.headers['content-security-policy']);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('unsafe-eval');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['x-frame-options']).toBe('DENY');
    expect(r.headers['referrer-policy']).toBe('no-referrer');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(String(r.headers['permissions-policy'])).toContain('microphone=(self)');
    expect(r.headers['x-powered-by']).toBeUndefined();
    expect(r.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('returns JSON 404 without internals', async () => {
    const r = await caller(c)('GET', '/v1/nope');
    expect(r.statusCode).toBe(404);
    expect(r.json().error.code).toBe('NOT_FOUND');
  });

  it('rejects bodies over 256 KB, bad JSON and other content types without leaking details', async () => {
    const s = await login(c);
    const call = caller(c, s);
    const big = await call('POST', '/v1/customers', { name: 'x'.repeat(300 * 1024) });
    expect(big.statusCode).toBe(413);
    const bad = await c.app.inject({ method: 'POST', url: '/v1/auth/otp/request', payload: '{"phone":', headers: { 'content-type': 'application/json' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.body).not.toMatch(/at .*\.(js|ts)|stack|SyntaxError/);
    const xml = await c.app.inject({ method: 'POST', url: '/v1/auth/otp/request', payload: '<phone/>', headers: { 'content-type': 'application/xml' } });
    expect(xml.statusCode).toBe(415);
  });

  it('rejects prototype pollution payloads', async () => {
    const r = await c.app.inject({
      method: 'POST', url: '/v1/auth/otp/request', payload: '{"phone":"9876543210","__proto__":{"admin":true}}', headers: { 'content-type': 'application/json' },
    });
    expect(r.statusCode).toBe(400);
    expect(({} as any).admin).toBeUndefined();
  });

  it('rejects non-UUID ids in paths', async () => {
    const s = await login(c);
    const r = await caller(c, s)('GET', "/v1/items/1' or '1'='1");
    expect([400, 403, 404]).toContain(r.statusCode);
    expect(r.body).not.toMatch(/syntax|postgres|pg_/i);
  });

  it('global per-IP rate limit', async () => {
    c.svc.limiter.reset();
    const call = caller(c, undefined, '10.200.0.1');
    let limited = 0;
    for (let i = 0; i < 620; i++) if ((await call('GET', '/v1/health')).statusCode === 429) limited++;
    expect(limited).toBeGreaterThan(0);
    c.svc.limiter.reset();
  });
});

describe('static web app serving', () => {
  it('serves the SPA but never files outside the web root', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const root = mkdtempSync(join(tmpdir(), 'vs-static-'));
    writeFileSync(join(root, 'secret.env'), 'TOP_SECRET=1');
    mkdirSync(join(root, 'dist'));
    writeFileSync(join(root, 'dist', 'index.html'), '<!doctype html><title>VoiceShop</title>');
    writeFileSync(join(root, 'dist', '.hidden'), 'dotfile');
    const s = await setupApp({ STATIC_DIR: join(root, 'dist') });
    try {
      const ok = await s.app.inject({ url: '/' });
      expect(ok.statusCode).toBe(200);
      expect(ok.body).toContain('VoiceShop');
      expect(ok.headers['content-security-policy']).toContain("script-src 'self'");
      expect((await s.app.inject({ url: '/khata' })).body).toContain('VoiceShop'); // SPA fallback
      for (const url of ['/../secret.env', '/%2e%2e/secret.env', '/%2e%2e%2fsecret.env', '/..%2fsecret.env', '/..%5csecret.env', '/.hidden', '/%2ehidden', '//secret.env']) {
        const r = await s.app.inject({ url });
        expect({ url, leaked: r.body.includes('TOP_SECRET') || r.body.includes('dotfile') }).toEqual({ url, leaked: false });
      }
      expect((await s.app.inject({ url: '/v1/../v1/health' })).statusCode).not.toBe(500);
    } finally {
      await s.close();
    }
  });
});
