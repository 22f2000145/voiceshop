// API client. The access token lives only in memory; the refresh token is an httpOnly cookie the
// browser sends to /v1/auth only. Refreshes are single-flight across tabs (Web Locks).

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public data: Record<string, any> = {},
  ) {
    super(message);
  }
}

let access: string | null = null;
let accessExp = 0;
const SHOP_KEY = 'vs.shop';

export function currentShopId(): string | null {
  try {
    const id = localStorage.getItem(SHOP_KEY);
    // anything else (an old or damaged value) would make the server refuse the refresh and sign the user out
    return id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id : null;
  } catch {
    return null;
  }
}
export function setShopId(id: string | null) {
  try {
    if (id) localStorage.setItem(SHOP_KEY, id);
    else localStorage.removeItem(SHOP_KEY);
  } catch {
    /* storage blocked */
  }
}

function setAccess(token: string, expiresIn: number) {
  access = token;
  accessExp = Date.now() + (expiresIn - 30) * 1000;
}

export function clearSession() {
  access = null;
  accessExp = 0;
}

type PinPrompt = (reason: string) => Promise<string | null>;
let askOwnerPin: PinPrompt = async () => null;
export function setOwnerPinPrompt(fn: PinPrompt) {
  askOwnerPin = fn;
}

let onLoggedOut: () => void = () => {};
export function setLoggedOutHandler(fn: () => void) {
  onLoggedOut = fn;
}

async function raw(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const h: Record<string, string> = { ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  return fetch(path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin', cache: 'no-store', redirect: 'error' });
}

async function parse(res: Response) {
  const ct = res.headers.get('content-type') ?? '';
  const data = ct.includes('application/json') ? await res.json() : await res.text();
  if (!res.ok) {
    const e = (data as any)?.error ?? {};
    throw new ApiError(res.status, e.code ?? 'ERROR', e.message ?? 'Something went wrong.', e);
  }
  return data;
}

let refreshing: Promise<boolean> | null = null;

/** Exchange the refresh cookie for a new access token (optionally scoped to a shop). */
export async function refreshAccess(shopId: string | null = currentShopId()): Promise<boolean> {
  if (refreshing) return refreshing;
  const run = async (): Promise<boolean> => {
    const res = await raw('POST', '/v1/auth/token/refresh', { shop_id: shopId }, { 'x-vs-csrf': '1' });
    if (res.status === 403) {
      const d = await res.json().catch(() => ({}));
      if (d?.error?.code === 'FORBIDDEN' && shopId) {
        setShopId(null);
        return refreshAccess(null);
      }
      throw new ApiError(403, d?.error?.code ?? 'FORBIDDEN', d?.error?.message ?? '', d?.error ?? {});
    }
    if (!res.ok) {
      clearSession();
      return false;
    }
    const j = await res.json();
    setAccess(j.access_token, j.expires_in);
    setShopId(j.shop_id);
    return true;
  };
  const locked = (): Promise<boolean> =>
    typeof navigator !== 'undefined' && navigator.locks ? (navigator.locks.request('vs-refresh', run) as unknown as Promise<boolean>) : run();
  refreshing = locked().finally(() => {
    refreshing = null;
  });
  return refreshing!;
}

export async function api<T = any>(method: string, path: string, body?: unknown, opts: { approval?: string; noRetry?: boolean } = {}): Promise<T> {
  if (!access || Date.now() > accessExp) {
    if (!(await refreshAccess())) {
      onLoggedOut();
      throw new ApiError(401, 'UNAUTHORIZED', 'Please sign in again.');
    }
  }
  const headers: Record<string, string> = { authorization: `Bearer ${access}` };
  if (opts.approval) headers['x-owner-approval'] = opts.approval;
  const res = await raw(method, `/v1${path}`, body, headers);
  try {
    return (await parse(res)) as T;
  } catch (e) {
    if (e instanceof ApiError && e.code === 'OWNER_APPROVAL_REQUIRED' && !opts.approval) {
      const token = await getApproval('Malik ka PIN chahiye');
      if (!token) throw e;
      return api(method, path, body, { ...opts, approval: token });
    }
    // Only an expired/invalid session is a reason to refresh or sign out. A wrong PIN is also a 401, and must
    // neither be re-sent (that would count as a second wrong try) nor end the session.
    if (e instanceof ApiError && e.status === 401 && e.code !== 'PIN_WRONG') {
      if (!opts.noRetry) {
        clearSession();
        return api(method, path, body, { ...opts, noRetry: true });
      }
      onLoggedOut();
    }
    throw e;
  }
}

/** Ask for the owner's PIN and exchange it for a single-use approval token. */
export async function getApproval(reason: string): Promise<string | null> {
  for (;;) {
    const pin = await askOwnerPin(reason);
    if (!pin) return null;
    try {
      const r = await api<{ approval_token: string }>('POST', '/auth/approve', { pin });
      return r.approval_token;
    } catch (e) {
      if (e instanceof ApiError && (e.code === 'PIN_WRONG' || e.code === 'PIN_LOCKED')) {
        reason = e.code === 'PIN_LOCKED' ? 'Bahut galat PIN. Thodi der baad.' : 'Galat PIN, phir se';
        if (e.code === 'PIN_LOCKED') {
          await askOwnerPin(reason);
          return null;
        }
        continue;
      }
      throw e;
    }
  }
}

// ---------- unauthenticated auth calls ----------
export async function requestOtp(phone: string) {
  return parse(await raw('POST', '/v1/auth/otp/request', { phone }));
}

export async function verifyOtp(phone: string, code: string, isOwner: boolean) {
  const j = await parse(await raw('POST', '/v1/auth/otp/verify', { phone, code, device_label: deviceLabel(), is_owner: isOwner }));
  if (j.access_token) setAccess(j.access_token, j.expires_in);
  return j;
}

export async function logout() {
  await raw('POST', '/v1/auth/logout', undefined, { 'x-vs-csrf': '1' }).catch(() => {});
  clearSession();
  setShopId(null);
}

function deviceLabel(): string {
  const ua = navigator.userAgent;
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac/.test(ua) ? 'Mac' : 'Web';
  const br = /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  return `${br} on ${os}`.slice(0, 40);
}

export function newId(): string {
  return crypto.randomUUID();
}
