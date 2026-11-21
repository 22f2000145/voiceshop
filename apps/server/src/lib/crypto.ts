import { argon2, createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const argon2Async = promisify(argon2);

export function b64key(s: string, label: string): Buffer {
  const k = Buffer.from(s, 'base64');
  if (k.length < 32) throw new Error(`${label} must be at least 32 bytes (base64)`);
  return k;
}

/** UUIDv7: time-ordered, 74 random bits. */
export function uuidv7(): string {
  const b = randomBytes(16);
  const ts = BigInt(Date.now());
  b[0] = Number((ts >> 40n) & 0xffn);
  b[1] = Number((ts >> 32n) & 0xffn);
  b[2] = Number((ts >> 24n) & 0xffn);
  b[3] = Number((ts >> 16n) & 0xffn);
  b[4] = Number((ts >> 8n) & 0xffn);
  b[5] = Number(ts & 0xffn);
  b[6] = (b[6]! & 0x0f) | 0x70;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function hmac(key: Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

export function sha256(data: string | Buffer): Buffer {
  return createHash('sha256').update(data).digest();
}

export function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function otpDigits(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

// ---------- argon2id (OWASP: m=19 MiB, t=2, p=1) ----------
const A2 = { memory: 19456, passes: 2, parallelism: 1, tagLength: 32 };

export async function hashSecret(secret: string): Promise<string> {
  const nonce = randomBytes(16);
  const tag = await argon2Async('argon2id', { message: secret, nonce, ...A2 });
  return `$argon2id$v=19$m=${A2.memory},t=${A2.passes},p=${A2.parallelism}$${nonce.toString('base64')}$${tag.toString('base64')}`;
}

export async function verifySecret(secret: string, stored: string): Promise<boolean> {
  const m = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([^$]+)\$([^$]+)$/.exec(stored);
  if (!m) return false;
  const tag = await argon2Async('argon2id', {
    message: secret,
    nonce: Buffer.from(m[4]!, 'base64'),
    memory: Number(m[1]),
    passes: Number(m[2]),
    parallelism: Number(m[3]),
    tagLength: 32,
  });
  return safeEqual(tag, Buffer.from(m[5]!, 'base64'));
}

/** A dummy hash to spend the same time when a user has no PIN (avoids timing oracles). */
let dummy: string | undefined;
export async function burnHashTime(secret: string): Promise<void> {
  dummy ??= await hashSecret('000000');
  await verifySecret(secret, dummy);
}

// ---------- Field encryption: AES-256-GCM, per-scope key via HKDF ----------
// Format: 0x01 | iv(12) | tag(16) | ciphertext
export class FieldCipher {
  private cache = new Map<string, Buffer>();
  constructor(private master: Buffer) {}

  private key(scope: string): Buffer {
    let k = this.cache.get(scope);
    if (!k) {
      k = Buffer.from(hkdfSync('sha256', this.master, Buffer.alloc(0), `voiceshop-field:${scope}`, 32));
      if (this.cache.size > 10_000) this.cache.clear();
      this.cache.set(scope, k);
    }
    return k;
  }

  encrypt(scope: string, plain: string): Buffer {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key(scope), iv);
    c.setAAD(Buffer.from(scope));
    const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return Buffer.concat([Buffer.from([1]), iv, c.getAuthTag(), ct]);
  }

  decrypt(scope: string, blob: Buffer): string {
    if (blob[0] !== 1) throw new Error('unknown ciphertext version');
    const d = createDecipheriv('aes-256-gcm', this.key(scope), blob.subarray(1, 13));
    d.setAAD(Buffer.from(scope));
    d.setAuthTag(blob.subarray(13, 29));
    return Buffer.concat([d.update(blob.subarray(29)), d.final()]).toString('utf8');
  }
}
