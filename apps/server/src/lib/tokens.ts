import { createPrivateKey, createPublicKey, type KeyObject } from 'node:crypto';
import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
import { uuidv7 } from './crypto';

const ISS = 'voiceshop';
const AUD = 'voiceshop-api';
export const ACCESS_TTL_S = 15 * 60;
export const APPROVAL_TTL_S = 5 * 60;
export const REFRESH_TTL_S = 30 * 24 * 3600;

export interface AccessClaims {
  sub: string;
  did: string;
  fam: string;
  shop?: string;
}

export interface ApprovalClaims {
  sub: string; // the owner who typed the PIN
  shop: string;
  did: string; // device it was typed on
  jti: string;
}

export class TokenService {
  private priv: KeyObject;
  private pub: KeyObject;

  constructor(privatePemB64: string) {
    this.priv = createPrivateKey(Buffer.from(privatePemB64, 'base64').toString('utf8'));
    if (this.priv.asymmetricKeyType !== 'ed25519') throw new Error('JWT key must be Ed25519');
    this.pub = createPublicKey(this.priv);
  }

  async access(c: AccessClaims): Promise<string> {
    return new SignJWT({ typ: 'access', did: c.did, fam: c.fam, ...(c.shop ? { shop: c.shop } : {}) })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'JWT' })
      .setSubject(c.sub)
      .setIssuer(ISS)
      .setAudience(AUD)
      .setIssuedAt()
      .setJti(uuidv7())
      .setExpirationTime(`${ACCESS_TTL_S}s`)
      .sign(this.priv);
  }

  async approval(c: Omit<ApprovalClaims, 'jti'>): Promise<{ token: string; jti: string }> {
    const jti = uuidv7();
    const token = await new SignJWT({ typ: 'approval', shop: c.shop, did: c.did })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'JWT' })
      .setSubject(c.sub)
      .setIssuer(ISS)
      .setAudience(AUD)
      .setIssuedAt()
      .setJti(jti)
      .setExpirationTime(`${APPROVAL_TTL_S}s`)
      .sign(this.priv);
    return { token, jti };
  }

  private async verify(token: string, typ: string): Promise<JWTPayload> {
    const { payload, protectedHeader } = await jwtVerify(token, this.pub, {
      issuer: ISS,
      audience: AUD,
      algorithms: ['EdDSA'],
      clockTolerance: 5,
      maxTokenAge: typ === 'access' ? ACCESS_TTL_S + 10 : APPROVAL_TTL_S + 10,
    });
    if (protectedHeader.alg !== 'EdDSA' || payload.typ !== typ) throw new Error('wrong token type');
    return payload;
  }

  async verifyAccess(token: string): Promise<AccessClaims> {
    const p = await this.verify(token, 'access');
    if (typeof p.sub !== 'string' || typeof p.did !== 'string' || typeof p.fam !== 'string') throw new Error('bad claims');
    return { sub: p.sub, did: p.did, fam: p.fam, ...(typeof p.shop === 'string' ? { shop: p.shop } : {}) };
  }

  async verifyApproval(token: string): Promise<ApprovalClaims> {
    const p = await this.verify(token, 'approval');
    if (typeof p.sub !== 'string' || typeof p.shop !== 'string' || typeof p.did !== 'string' || typeof p.jti !== 'string')
      throw new Error('bad claims');
    return { sub: p.sub, shop: p.shop, did: p.did, jti: p.jti };
  }
}
