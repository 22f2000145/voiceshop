import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, logout, refreshAccess, requestOtp, setLoggedOutHandler, setOwnerPinPrompt, setShopId, verifyOtp } from './api';
import { schemas } from '@voiceshop/core';
import { Button, ErrorText, Field, PinPad } from './ui';
import Billing from './screens/billing/Billing';
import Items from './screens/Items';
import Khata from './screens/Khata';
import Stock from './screens/Stock';
import Reports from './screens/Reports';
import More from './screens/More';

export interface Me {
  user: { id: string; phone_masked: string; has_pin: boolean };
  device_id: string;
  shops: Array<{ id: string; name: string; role: string }>;
  current_shop: null | { id: string; name: string; role: 'owner' | 'manager' | 'staff'; permissions: string[]; pin_permissions: string[] };
  pending_devices: Array<{ id: string; label: string | null; approve_after: string }>;
}

type Phase = 'loading' | 'login' | 'pending' | 'pin' | 'shop' | 'app';
const TABS = [
  ['bill', 'Bill', '🧾'],
  ['items', 'Saman', '📦'],
  ['khata', 'Khata', '📒'],
  ['stock', 'Stock', '📊'],
  ['reports', 'Hisaab', '📈'],
  ['more', 'More', '⚙️'],
] as const;
type Tab = (typeof TABS)[number][0];
const LOCK_AFTER_MS = 5 * 60_000;

export default function App() {
  const [phase, setPhase] = useState<Phase>('loading');
  const [me, setMe] = useState<Me | null>(null);
  const [tab, setTab] = useState<Tab>('bill');
  const [pinAsk, setPinAsk] = useState<{ reason: string; resolve: (p: string | null) => void } | null>(null);
  const [locked, setLocked] = useState(false);
  const lastActive = useRef(Date.now());
  const [pendingInfo, setPendingInfo] = useState<string | null>(null);

  const loadMe = useCallback(async () => {
    const m = await api<Me>('GET', '/me');
    setMe(m);
    if (!m.user.has_pin) setPhase('pin');
    else if (!m.current_shop) setPhase('shop');
    else setPhase('app');
    return m;
  }, []);

  const boot = useCallback(async () => {
    try {
      if (await refreshAccess()) await loadMe();
      else setPhase('login');
    } catch (e) {
      if (e instanceof ApiError && e.code === 'DEVICE_PENDING') {
        setPendingInfo(String(e.data.approve_after ?? ''));
        setPhase('pending');
      } else setPhase('login');
    }
  }, [loadMe]);

  useEffect(() => {
    setOwnerPinPrompt((reason) => new Promise((resolve) => setPinAsk({ reason, resolve })));
    setLoggedOutHandler(() => {
      setMe(null);
      setPhase('login');
    });
    void boot();
  }, [boot]);

  // App lock after inactivity (spec 10.2.5)
  useEffect(() => {
    if (phase !== 'app') return;
    const bump = () => (lastActive.current = Date.now());
    const check = () => {
      if (Date.now() - lastActive.current > LOCK_AFTER_MS) setLocked(true);
    };
    const vis = () => (document.visibilityState === 'visible' ? check() : bump());
    window.addEventListener('pointerdown', bump);
    window.addEventListener('keydown', bump);
    document.addEventListener('visibilitychange', vis);
    const t = setInterval(check, 15_000);
    return () => {
      window.removeEventListener('pointerdown', bump);
      window.removeEventListener('keydown', bump);
      document.removeEventListener('visibilitychange', vis);
      clearInterval(t);
    };
  }, [phase]);

  const switchShop = async (id: string | null) => {
    setShopId(id);
    await refreshAccess(id);
    await loadMe();
  };

  return (
    <div className="app">
      {phase === 'loading' && <p className="center muted">Loading…</p>}
      {phase === 'login' && <Login onDone={(pending, after) => (pending ? (setPendingInfo(after ?? ''), setPhase('pending')) : void loadMe())} />}
      {phase === 'pending' && (
        <div className="card center">
          <h2>Naya device</h2>
          <Button big onClick={async () => { await logout(); setPhase('login'); }}>Main malik hoon: OTP se login</Button>
          <p className="muted small">Staff: apne purane phone par <strong>More → Devices</strong> se approve karein, ya {pendingInfo ? new Date(pendingInfo).toLocaleString('en-IN') : '24 ghante'} tak rukein.</p>
          <Button kind="ghost" onClick={() => void boot()}>Phir se check karein</Button>
        </div>
      )}
      {phase === 'pin' && <SetPin onDone={() => void loadMe()} />}
      {phase === 'shop' && me && <ShopPicker me={me} onPick={(id) => void switchShop(id)} />}
      {phase === 'app' && me?.current_shop && (
        <>
          <header className="top">
            <strong>{me.current_shop.name}</strong>
            <span className="muted small">{me.current_shop.role}</span>
          </header>
          <main>
            {tab === 'bill' && <Billing me={me} />}
            {tab === 'items' && <Items me={me} />}
            {tab === 'khata' && <Khata me={me} />}
            {tab === 'stock' && <Stock me={me} />}
            {tab === 'reports' && <Reports me={me} />}
            {tab === 'more' && <More me={me} reload={() => void loadMe()} switchShop={(id) => void switchShop(id)} onLogout={async () => { await logout(); setMe(null); setPhase('login'); }} />}
          </main>
          <nav className="tabs" aria-label="Main">
            {TABS.map(([k, label, icon]) => (
              <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)} aria-current={tab === k ? 'page' : undefined}>
                <span aria-hidden>{icon}</span>
                {label}
              </button>
            ))}
          </nav>
        </>
      )}
      {locked && (
        <LockScreen
          onUnlock={() => {
            lastActive.current = Date.now();
            setLocked(false);
          }}
        />
      )}
      {pinAsk && (
        <PinPad
          title="Malik ka PIN"
          note={pinAsk.reason}
          onDone={(p) => {
            pinAsk.resolve(p);
            setPinAsk(null);
          }}
        />
      )}
    </div>
  );
}

function Login({ onDone }: { onDone: (pending: boolean, after?: string) => void }) {
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [consent, setConsent] = useState(false);
  const [isOwner, setIsOwner] = useState(false);
  const send = async () => {
    setErr(null);
    setBusy(true);
    try {
      await requestOtp(phone);
      setSent(true);
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  };
  const verify = async () => {
    setErr(null);
    setBusy(true);
    try {
      const r = await verifyOtp(phone, code, isOwner);
      onDone(r.status === 'pending_approval', r.approve_after);
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="card narrow" onSubmit={(e) => (e.preventDefault(), sent ? verify() : send())}>
      <h1>VoiceShop</h1>
      <p className="muted">Bol ke bill banao. Khata, stock, hisaab — sab ek jagah.</p>
      <Field label="Mobile number">
        <input inputMode="tel" autoComplete="tel" maxLength={14} value={phone} onChange={(e) => setPhone(e.target.value)} disabled={sent} required />
      </Field>
      {!sent && (
        <label className="check">
          <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
          <span>
            Main 18+ hoon. Mera data sirf meri dukaan ke hisaab ke liye use hoga, becha nahi jayega. Bill aur khata ka data GST kanoon ke liye
            ~8 saal rakha jata hai. Mic sirf tab sunta hai jab aap mic button dabate hain; awaaz store nahi hoti.
          </span>
        </label>
      )}
      <label className="check">
        <input type="checkbox" checked={isOwner} onChange={(e) => setIsOwner(e.target.checked)} />
        <span><strong>Main dukaan ka malik hoon</strong> (OTP registered number par aayega)</span>
      </label>
      {sent && (
        <Field label="OTP (6 digits)">
          <input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} required />
        </Field>
      )}
      <ErrorText error={err} />
      <Button type="submit" big disabled={busy || (!sent && !consent)}>{sent ? 'Login' : 'OTP bhejo'}</Button>
      {sent && <Button kind="ghost" onClick={() => (setSent(false), setCode(''))}>Number badlo</Button>}
    </form>
  );
}

function SetPin({ onDone }: { onDone: () => void }) {
  const [first, setFirst] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  return (
    <>
      <ErrorText error={err} />
      <PinPad
        key={first ?? 'a'}
        title={first ? 'PIN dobara daalo' : 'Naya PIN banao (4–6 digit)'}
        note="Yeh PIN app kholne aur zaroori kaam (void, UPI badalna) ke liye hai. 1234 jaise aasaan PIN nahi chalenge."
        onDone={async (p) => {
          if (!p) return;
          if (!first) {
            if (schemas.isWeakPin(p)) return setErr(new Error('Yeh PIN bahut aasaan hai (jaise 1234, 1111, 2580). Koi aur PIN chuno.'));
            setErr(null);
            return setFirst(p);
          }
          if (p !== first) {
            setErr(new Error('Dono PIN alag hain.'));
            return setFirst(null);
          }
          try {
            await api('POST', '/auth/pin', { pin: p });
            onDone();
          } catch (e) {
            setErr(e);
            setFirst(null);
          }
        }}
      />
    </>
  );
}

function ShopPicker({ me, onPick }: { me: Me; onPick: (id: string) => void }) {
  const [name, setName] = useState('');
  const [upi, setUpi] = useState('');
  const [start, setStart] = useState<'empty' | 'example'>('empty');
  const [err, setErr] = useState<unknown>(null);
  const create = async () => {
    setErr(null);
    try {
      const r = await api('POST', '/shops', { name, upi_vpa: upi || null, start });
      onPick(r.shop.id);
    } catch (e) {
      setErr(e);
    }
  };
  return (
    <div className="card narrow">
      {me.shops.length > 0 && (
        <>
          <h2>Dukaan chuno</h2>
          {me.shops.map((s) => (
            <Button key={s.id} kind="ghost" onClick={() => onPick(s.id)}>{s.name} · {s.role}</Button>
          ))}
          <hr />
        </>
      )}
      <h2>Nayi dukaan</h2>
      <Field label="Dukaan ka naam"><input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} /></Field>
      <Field label="UPI ID (QR ke liye)"><input value={upi} maxLength={60} placeholder="naam@okaxis" onChange={(e) => setUpi(e.target.value.trim())} /></Field>
      <div className="seg">
        <button className={start === 'empty' ? 'on' : ''} onClick={() => setStart('empty')}>Khaali shuru karo</button>
        <button className={start === 'example' ? 'on' : ''} onClick={() => setStart('example')}>Example dukaan</button>
      </div>
      <ErrorText error={err} />
      <Button big disabled={!name.trim()} onClick={create}>Shuru karo</Button>
    </div>
  );
}

function LockScreen({ onUnlock }: { onUnlock: () => void }) {
  const [err, setErr] = useState<unknown>(null);
  const [tries, setTries] = useState(0); // a fresh, empty pad after each wrong try
  return (
    <div className="lock">
      <ErrorText error={err} />
      <PinPad
        key={tries}
        note={err ? 'Galat PIN, phir se daalein' : undefined}
        title="App locked — PIN daalo"
        onDone={async (p) => {
          if (!p) return;
          try {
            await api('POST', '/auth/pin/verify', { pin: p });
            onUnlock();
          } catch (e) {
            setErr(e);
            setTries((n) => n + 1);
          }
        }}
      />
    </div>
  );
}

