/**
 * The demo page (ADR 021). Three panes:
 *   - a guide that walks the visitor through the story, one person at a time;
 *   - the real Treasury Console (iframe), "signed in" as the chosen person;
 *   - that person's signing device: Ana's phone runs the real signing page with a real
 *     non-extractable WebCrypto key; the others hold simulated hardware keys.
 * Every request from the console or the signing page comes here (frame-prelude.ts) and goes on to
 * the backend in a worker. Nothing leaves the browser.
 */
import '../../console/src/safe-text.js'; // the same filter as the console, for every text the shell shows
import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { keyRegistrationMessage } from '@stellaros/kernel';
import { checkRound, type RoundCheck } from '../../signer/src/verify.js';
import { createKey, ed25519Supported, loadKey, sep53SignInApp } from '../../signer/src/inapp-key.js';
import type { DemoRequest, DemoResponse, Persona } from './backend.js';

/** The team's contact link. Must equal SITE_CONTACT in apps/site/build.ts (the site's 'Contact the team'). */
const CONTACT = 'mailto:jay@quorelia.org';

// ---------------------------------------------------------------------------------------------
// Worker client

const worker = new Worker('worker.js', { type: 'module' });
let nextId = 1;
const pending = new Map<number, (r: DemoResponse) => void>();
/** The worker pushes {type:'changed', from} after writes and confirmations; the page subscribes. */
const changeListeners = new Set<(from: string) => void>();
const workerReady = new Promise<void>((resolve, reject) => {
  worker.addEventListener('message', (e: MessageEvent<{ type: string; id?: number; res?: DemoResponse; message?: string; from?: string }>) => {
    if (e.data.type === 'ready') resolve();
    else if (e.data.type === 'fatal') reject(new Error(e.data.message));
    else if (e.data.type === 'changed') for (const l of changeListeners) l(e.data.from ?? 'page');
    else if (e.data.type === 'response') {
      pending.get(e.data.id!)?.(e.data.res!);
      pending.delete(e.data.id!);
    }
  });
  worker.addEventListener('error', (e) => reject(new Error(e.message || 'the demo database could not start')));
});
function call(req: DemoRequest): Promise<DemoResponse> {
  const id = nextId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    worker.postMessage({ id, req });
  });
}
/** Requests made by the page itself act for the person's device (phone home, hardware key). */
async function api<T>(req: DemoRequest): Promise<T> {
  const r = await call({ from: 'device', ...req });
  const body = r.body as T & { error?: { message: string } };
  if (r.status >= 400) throw new Error(body.error?.message ?? `error ${r.status}`);
  return body;
}

const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const narrow = () => matchMedia('(max-width: 820px)').matches;
/** Up to 1180px the guide sits above the panes (at 820px and below everything stacks): take the
 * visitor, and keyboard focus, to a pane's title (#guide-title, #console-title, #device-title). */
const jumpTo = (id: string) => {
  const el = document.getElementById(id);
  el?.focus({ preventScroll: true });
  el?.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' });
};

// ---------------------------------------------------------------------------------------------
// Small persisted preferences (per visitor, this browser only).

const pref = {
  get: (k: string) => {
    try {
      return localStorage.getItem(`demo.${k}`);
    } catch {
      return null;
    }
  },
  set: (k: string, v: string) => {
    try {
      localStorage.setItem(`demo.${k}`, v);
    } catch {
      /* private mode: fine */
    }
  },
};

async function resetDemo() {
  worker.terminate();
  try {
    localStorage.clear();
  } catch {
    /* ignore */
  }
  // The demo database (PGlite) and the in-app key store, plus anything else this origin holds.
  const names = new Set(['/pglite/treasury-demo', 'stellaros-signer']);
  for (const d of (await indexedDB.databases?.().catch(() => [])) ?? []) if (d.name) names.add(d.name);
  await Promise.all([...names].map((name) => new Promise((r) => {
    const q = indexedDB.deleteDatabase(name);
    q.onsuccess = q.onerror = q.onblocked = () => r(null);
  })));
  location.reload();
}

// ---------------------------------------------------------------------------------------------

interface World {
  orgId: string;
  personas: Persona[];
  supplier: { name: string; address: string };
  progress: { anaKey: boolean; vault: boolean; proposalId: string | null; proposalState: string | null; roundState: string | null; anaSigned: boolean; signatures: number };
}
type DeviceView = { kind: 'home' } | { kind: 'signer'; hash: string } | { kind: 'hardware'; roundId: string; ticket: string };
/**
 * A console iframe. A new one loads hidden on top and is revealed once its data has rendered; the
 * one it replaces stays underneath until the fade ends (retired). On a persona switch the outgoing
 * frame goes inert at once (stale), so nobody clicks the previous person's buttons. personId is
 * who the frame acts for ('' = whoever is selected).
 */
interface Frame { id: number; src: string; restoreY: number; shown: boolean; personId: string; stale?: boolean; retired?: boolean }

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-6)}`;
let frameSeq = 0;
/** Roles that may read the audit log: the same list as KernelService.auditTrail in apps/api. */
const AUDIT_READERS = ['owner', 'admin', 'viewer'];
/** Pages each role can open; anything else falls back to the Inbox. */
const allowed = (role: string, route: string) =>
  !((route.startsWith('#/audit') && !AUDIT_READERS.includes(role)) || (route.startsWith('#/new') && role === 'viewer'));

/**
 * The audit export: the org's log exactly as GET /v1/orgs/:orgId/audit returns it ({ records,
 * verification }), saved as a file for verify.html to check. Returns the file name and record count.
 */
async function downloadAudit(orgId: string, personId: string): Promise<{ name: string; count: number }> {
  const body = await api<{ records: unknown[] }>({ method: 'GET', path: `/v1/orgs/${orgId}/audit`, persona: personId, from: 'shell' });
  const name = `treasury-demo-audit-${new Date().toISOString().slice(0, 10)}.json`;
  const url = URL.createObjectURL(new Blob([`${JSON.stringify(body, null, 2)}\n`], { type: 'application/json' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return { name, count: body.records.length };
}

function App() {
  const [world, setWorld] = useState<World | null>(null);
  const [fatal, setFatal] = useState('');
  const [personaId, setPersonaId] = useState(pref.get('persona') ?? '');
  const [frames, setFrames] = useState<Frame[]>(() => [{ id: frameSeq++, src: `console.html${pref.get('route') ?? '#/'}`, restoreY: 0, shown: true, personId: '' }]);
  const [device, setDevice] = useState<DeviceView>({ kind: 'home' });
  const [deviceReady, setDeviceReady] = useState(false);
  const [auditSeen, setAuditSeen] = useState(pref.get('auditSeen') === '1');
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetting, setResetting] = useState(false);
  const frameEls = useRef(new Map<number, HTMLIFrameElement>());
  const deviceFrame = useRef<HTMLIFrameElement>(null);
  const worldSig = useRef('');
  const progressSig = useRef('');
  const consoleTitle = useRef<HTMLDivElement>(null);
  const deviceToken = useRef(0);
  const deferredReload = useRef<(() => void) | null>(null);
  const resetStart = useRef<HTMLButtonElement>(null);
  const resetWasOpen = useRef(false);

  const persona = world?.personas.find((p) => p.personId === personaId) ?? world?.personas[1];
  const personaRef = useRef(persona);
  personaRef.current = persona;

  const framesRef = useRef(frames);
  framesRef.current = frames;

  /** The console page now on screen (the guide's last step watches for the audit log). */
  const noteRoute = (hash: string) => {
    pref.set('route', hash || '#/');
    if (hash === '#/audit' && personaRef.current && AUDIT_READERS.includes(personaRef.current.role)) {
      setAuditSeen(true);
      pref.set('auditSeen', '1');
    }
  };

  const reveal = (id: number) => {
    const f = framesRef.current.find((x) => x.id === id);
    if (!f || f.shown || f.retired) return; // a replaced frame's late fallback or ready must not come back
    const win = frameEls.current.get(id)?.contentWindow;
    try {
      if (f.restoreY) win?.scrollTo(0, f.restoreY);
      noteRoute(win?.location.hash ?? '');
    } catch {
      /* same origin, should not happen */
    }
    setFrames((fs) =>
      fs.some((x) => x.id === id)
        ? fs.flatMap((x): Frame[] => (x.id === id ? [{ ...x, shown: true }] : x.shown || x.retired ? [{ ...x, shown: false, retired: true }] : []))
        : fs,
    );
    // Drop the old frame once the new one has faded in over it (160 ms; instant without motion).
    window.setTimeout(() => setFrames((fs) => fs.filter((x) => !x.retired)), reducedMotion() ? 0 : 220);
  };

  /** Load the console again (keepScroll: same page refreshed) behind the current one, then swap. */
  const loadConsole = (route: string | null, keepScroll: boolean, switching = false) => {
    const id = frameSeq++;
    const personId = personaRef.current?.personId ?? '';
    deferredReload.current = null;
    setFrames((fs) => {
      const cur = fs.find((f) => f.shown) ?? fs[0];
      const win = cur ? frameEls.current.get(cur.id)?.contentWindow : undefined;
      let hash = route;
      let y = 0;
      try {
        hash ??= win?.location.hash || '#/';
        y = keepScroll ? (win?.scrollY ?? 0) : 0;
      } catch {
        hash ??= '#/';
      }
      const kept = fs.filter((f) => f.shown || f.retired).map((f) => (switching && f.shown ? { ...f, stale: true } : f));
      return [...kept, { id, src: `console.html${hash}`, restoreY: y, shown: false, personId }];
    });
    window.setTimeout(() => reveal(id), 2500); // fallback if the frame never reports ready
  };

  const refresh = async (from: string) => {
    const w = await api<World>({ method: 'GET', path: '/demo/world', from: 'shell' });
    const sig = JSON.stringify(w);
    if (sig === worldSig.current) return;
    worldSig.current = sig;
    const p = JSON.stringify(w.progress);
    const progressChanged = progressSig.current !== '' && progressSig.current !== p;
    progressSig.current = p;
    setWorld(w);
    // Changes the console made itself are already on its screen; everything else (a device
    // signed, the network confirmed) is shown by refreshing the console in place.
    // The safety poll only updates the guide: its GET can queue behind the console's own write.
    if (progressChanged && from !== 'console' && from !== 'poll') reloadWhenIdle();
  };

  /** Refresh the console in place, but not while the visitor is typing in it: wait until focus leaves the form. */
  const reloadWhenIdle = () => {
    const cur = framesRef.current.find((f) => f.shown && !f.stale);
    let doc: Document | undefined;
    try {
      doc = cur ? frameEls.current.get(cur.id)?.contentDocument ?? undefined : undefined;
    } catch {
      doc = undefined;
    }
    const typing = () => !!doc && doc.hasFocus() && /^(INPUT|SELECT|TEXTAREA)$/.test(doc.activeElement?.tagName ?? '');
    if (!doc || !typing()) return loadConsole(null, true);
    if (deferredReload.current) return; // already waiting
    const run = () => {
      if (deferredReload.current !== run) return; // cancelled: the console moved on by itself
      if (typing()) return; // focus went to another field
      deferredReload.current = null;
      doc!.removeEventListener('focusout', onOut);
      loadConsole(null, true);
    };
    const onOut = () => window.setTimeout(run, 0);
    deferredReload.current = run;
    doc.addEventListener('focusout', onOut);
  };

  useEffect(() => {
    workerReady.then(() => refresh('shell'), (e: Error) => setFatal(e.message));
    // Notices that arrive together (a device signed, then the network confirmed) cause one refresh.
    // The console reloads only if something other than the console itself changed the world.
    const sources = new Set<string>();
    let timer = 0;
    const onChange = (from: string) => {
      sources.add(from);
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        const all = [...sources];
        sources.clear();
        void refresh(all.find((x) => x !== 'console') ?? 'console').catch(() => undefined);
      }, 80);
    };
    changeListeners.add(onChange);
    // Warm the HTTP cache for the signing page while the visitor reads (fetch: allowed by connect-src 'self').
    workerReady.then(() => window.setTimeout(() => ['signer.html', 'signer.js'].forEach((u) => void fetch(u).catch(() => undefined)), 2000), () => undefined);
    // Safety net only; changes normally arrive as push notices from the worker.
    const t = setInterval(() => document.visibilityState === 'visible' && void workerReady.then(() => refresh('poll')).catch(() => undefined), 10_000);
    return () => {
      changeListeners.delete(onChange);
      clearInterval(t);
      clearTimeout(timer);
    };
  }, []);

  // Bridge: requests and links from the console and signing-page iframes.
  useEffect(() => {
    const on = (e: MessageEvent<{ type: string; frame?: string; req?: DemoRequest; url?: string; hash?: string }>) => {
      if (e.origin !== location.origin) return;
      let consoleId: number | undefined;
      for (const [id, el] of frameEls.current) if (el.contentWindow === e.source) consoleId = id;
      const fromConsole = consoleId !== undefined;
      const fromDevice = e.source === deviceFrame.current?.contentWindow;
      if (!fromConsole && !fromDevice) return;
      // Who acts: the person the console frame was opened for, else the one selected now.
      const who = (fromConsole ? framesRef.current.find((f) => f.id === consoleId)?.personId : '') || personaRef.current?.personId;
      if (e.data.type === 'demo-api' && e.ports[0]) {
        const port = e.ports[0];
        void workerReady.then(() => call({ ...e.data.req!, from: fromConsole ? 'console' : 'device', ...(who ? { persona: who } : {}) })).then((res) => port.postMessage(res));
      } else if (e.data.type === 'demo-ready') {
        if (fromConsole) reveal(consoleId!);
        else setDeviceReady(true);
      } else if (e.data.type === 'demo-open' && fromConsole) {
        const frag = new URLSearchParams((e.data.url ?? '').split('#')[1] ?? '');
        const round = frag.get('round');
        const ticket = frag.get('ticket');
        setDeviceReady(false);
        const token = ++deviceToken.current;
        window.setTimeout(() => token === deviceToken.current && setDeviceReady(true), 2000); // fallback
        if (frag.get('setup')) setDevice({ kind: 'signer', hash: `setup=${encodeURIComponent(frag.get('setup')!)}` });
        else if (round && ticket) {
          const p = personaRef.current;
          if (p?.device === 'phone' && !p.simulatedPhone) setDevice({ kind: 'signer', hash: `round=${encodeURIComponent(round)}&ticket=${encodeURIComponent(ticket)}` });
          else setDevice({ kind: 'hardware', roundId: round, ticket });
        }
        document.getElementById('device')?.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'nearest' });
      } else if (e.data.type === 'demo-route' && fromConsole && typeof e.data.hash === 'string') {
        const shown = framesRef.current.find((f) => f.shown);
        if (shown && shown.id !== consoleId) return; // a frame still loading in the background: noted on reveal
        deferredReload.current = null;
        noteRoute(e.data.hash);
      }
    };
    addEventListener('message', on);
    return () => removeEventListener('message', on);
  }, []);

  useEffect(() => {
    if (confirmReset) document.getElementById('reset-yes')?.focus();
    else if (resetWasOpen.current) resetStart.current?.focus();
    resetWasOpen.current = confirmReset;
  }, [confirmReset]);

  const become = (name: string, to?: string) => {
    const p = world?.personas.find((x) => x.displayName === name);
    if (!p) return;
    if (p.personId === persona?.personId && !to) return; // tapping yourself changes nothing
    let route = to ?? pref.get('route') ?? '#/';
    if (!allowed(p.role, route)) route = '#/';
    personaRef.current = p; // the new frame's first requests already act as the new person
    setPersonaId(p.personId);
    pref.set('persona', p.personId);
    pref.set('route', route);
    setDevice({ kind: 'home' });
    loadConsole(route, false, true);
    requestAnimationFrame(() => {
      consoleTitle.current?.focus({ preventScroll: true });
      if (narrow()) consoleTitle.current?.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' });
    });
  };

  if (fatal) return <div class="fatal panel"><h2>The demo could not start</h2><p>{fatal}</p><p class="muted">It needs a recent Chrome, Edge, Firefox or Safari with storage enabled (not a private window in some browsers).</p><button onClick={() => void resetDemo()}>Reset and try again</button></div>;

  const loading = !world || !persona || resetting;
  const sitebar = (
    <header class="sitebar">
      <a class="mark" href="../"><Mark /><span class="brand-text"><span>Stellar<b>OS</b></span><small>Treasury Console</small></span></a>
      <span class="ver">Demo · test version</span>
      <p class="sim"><b>●</b> Simulated in your browser. No real money, no real network, nothing sent to any server.</p>
      <nav class="sitenav" aria-label="Site">
        <a href="./" aria-current="page">Demo</a>
        <a href="architecture.html">How it works</a>
        <a href="../">Overview</a>
        <a href={CONTACT}>Contact</a>
      </nav>
      {confirmReset ? (
        <span class="reset-confirm" role="group" aria-label="Start over" onKeyDown={(e) => e.key === 'Escape' && setConfirmReset(false)}>
          <span class="muted">Delete the demo data in this browser?</span>
          <button class="small danger" id="reset-yes" onClick={() => { setResetting(true); void resetDemo(); }}>Delete and restart</button>
          <button class="ghost small" onClick={() => setConfirmReset(false)}>Cancel</button>
        </span>
      ) : (
        <button class="ghost small" ref={resetStart} disabled={loading} onClick={() => setConfirmReset(true)}>Start over</button>
      )}
    </header>
  );

  if (loading)
    return (
      <>
        {sitebar}
        <nav class="people" aria-label="Who are you in the demo?">
          <span class="muted">You are:</span>
          {['Pam', 'Ana', 'Ben', 'Cy', 'Safe'].map((n) => <span key={n} class="person skeleton">{n}</span>)}
        </nav>
        <div class="layout">
          <aside class="pane guide boot" aria-label="Guide"><div class="pane-title">Guide</div><div class="skel-lines" aria-hidden="true"><i /><i /><i /><i /></div></aside>
          <section class="pane console" aria-label="Treasury Console">
            <div class="pane-title">Treasury Console</div>
            <div class="console-stage boot">
              <div class="boot-status" role="status" aria-live="polite"><div class="spinner" aria-hidden="true" /><p>{resetting ? 'Clearing the demo…' : 'Starting the demo database in your browser…'}</p><p class="muted">First visit downloads the database engine once; later visits start much faster.</p></div>
              {/* The wait is the time to meet the cast (the guide shows the same card above step 1). */}
              {!resetting && pref.get('introSeen') !== '1' && <Story />}
            </div>
          </section>
          <section class="pane device" id="device" aria-label="Signing device"><div class="pane-title">Signing device</div><div class="device-body"><div class="skel-lines" aria-hidden="true"><i /><i /></div></div></section>
        </div>
      </>
    );

  return (
    <>
      {sitebar}
      <nav class="people" aria-label="Who are you in the demo?">
        <span class="muted">You are:</span>
        {world.personas.map((p) => (
          <button key={p.personId} class={`person ${p.personId === persona.personId ? 'on' : ''}`} aria-pressed={p.personId === persona.personId} onClick={() => become(p.displayName)} title={p.title}>
            <strong>{p.displayName}</strong> <span>{p.role === 'admin' && p.displayName === 'Safe' ? 'cold backup' : p.role}</span>
          </button>
        ))}
      </nav>
      <div class="layout">
        <Guide world={world} persona={persona} auditSeen={auditSeen} deviceOpen={device.kind !== 'home'} become={become} />
        <section class="pane console" aria-label="Treasury Console">
          <div class="pane-title" id="console-title" ref={consoleTitle} tabIndex={-1}>{persona.displayName}'s console <span class="muted">· {persona.title}</span></div>
          <div class="console-stage">
            {frames.map((f) => (
              <iframe
                key={f.id}
                ref={(el) => {
                  if (el) frameEls.current.set(f.id, el);
                  else frameEls.current.delete(f.id);
                }}
                src={f.src}
                title={f.shown && !f.stale ? 'Treasury Console' : f.shown || f.retired ? 'Treasury Console (previous)' : 'Treasury Console (loading)'}
                class={f.retired ? (f.stale ? 'retired stale' : 'retired') : f.stale ? 'shown stale' : f.shown ? 'shown' : 'incoming'}
                {...(f.shown && !f.stale ? {} : { 'aria-hidden': 'true', tabIndex: -1 })}
                {...(f.stale || f.retired ? { inert: true } : {})}
              />
            ))}
          </div>
        </section>
        <section class="pane device" id="device" aria-label={`${persona.displayName}'s signing device`}>
          <div class="pane-title" id="device-title" tabIndex={-1}>{deviceTitle(persona)}</div>
          <div class="device-body">
            {device.kind === 'signer' ? (
              <>
                {!deviceReady && <p class="device-wait muted" role="status">Opening the signing page…</p>}
                <iframe key={device.hash} ref={deviceFrame} class={deviceReady ? 'shown' : 'incoming'} src={`signer.html#${device.hash}`} title="Signing page" />
                <button class="ghost small device-close" onClick={() => setDevice({ kind: 'home' })}>Close</button>
              </>
            ) : device.kind === 'hardware' ? (
              <Hardware persona={persona} roundId={device.roundId} ticket={device.ticket} done={() => setDevice({ kind: 'home' })} />
            ) : (
              <DeviceHome persona={persona} onChange={() => refresh('device')} />
            )}
          </div>
          {/* Stacked layouts only (CSS, 1180px and below): the guide with the next step is above this pane. */}
          <button class="ghost small jump" onClick={() => jumpTo('guide-title')}>Back to the guide <span aria-hidden="true">↑</span></button>
        </section>
      </div>
      <footer class="foot muted">StellarOS Treasury Console, developed by <a href="https://www.quorelia.org/" rel="noopener">Quorelia</a>. Independent software; not affiliated with, sponsored or endorsed by the Stellar Development Foundation. Addresses and keys here exist only in this simulation.</footer>
    </>
  );
}

/** Logo: the quorum mark. Two lit stars joined (the signatures that agreed), one open ring (a signer not needed): 2 of 3. */
/** The StellarOS mark: the four-pointed star on the lit horizon (brand/stellaros-mark.svg). */
const Mark = () => (
  <svg width="24" height="24" viewBox="0 0 64 64" aria-hidden="true"><defs><linearGradient id="sos-s" x1="18" y1="14" x2="46" y2="50" gradientUnits="userSpaceOnUse"><stop stop-color="#fff" /><stop offset=".55" stop-color="#F3F6FC" /><stop offset="1" stop-color="#B9A8FF" /></linearGradient><linearGradient id="sos-h" x1="32" y1="10" x2="32" y2="40" gradientUnits="userSpaceOnUse"><stop stop-color="#64BFFF" /><stop offset="1" stop-color="#64BFFF" stop-opacity="0" /></linearGradient><radialGradient id="sos-g" cx="32" cy="46" r="36" gradientUnits="userSpaceOnUse"><stop offset=".86" stop-color="#1E6FE0" stop-opacity="0" /><stop offset=".97" stop-color="#2B8CFF" stop-opacity=".55" /><stop offset="1" stop-color="#64BFFF" stop-opacity="0" /></radialGradient><clipPath id="sos-c"><rect width="64" height="64" rx="14" /></clipPath></defs><g clip-path="url(#sos-c)"><rect width="64" height="64" fill="#070A12" /><circle cx="32" cy="46" r="36" fill="url(#sos-g)" /><circle cx="32" cy="46" r="35" fill="none" stroke="url(#sos-h)" stroke-width="1.6" /><path transform="translate(32 34) scale(.6) translate(-32 -32)" d="M32 6 C33.6 21.5 42.5 30.4 58 32 C42.5 33.6 33.6 42.5 32 58 C30.4 42.5 21.5 33.6 6 32 C21.5 30.4 30.4 21.5 32 6Z" fill="url(#sos-s)" /></g><rect x=".75" y=".75" width="62.5" height="62.5" rx="13.25" fill="none" stroke="#A7B3C6" stroke-opacity=".22" stroke-width="1.5" /></svg>
);

const deviceTitle = (p: Persona) =>
  p.device === 'phone' ? `${p.displayName}'s phone${p.simulatedPhone ? ' (simulated)' : ''}` : p.device === 'hardware' ? `${p.displayName}'s hardware key (simulated)` : `${p.displayName} has no signing device`;

// ---------------------------------------------------------------------------------------------

/** Who is who. On the boot screen while the database starts, then above step 1 until hidden or step 1 is done. */
function Story({ onHide }: { onHide?: () => void }) {
  return (
    <section class="story" aria-labelledby="story-title">
      <h3 id="story-title">The story</h3>
      <p>Andes Trading Co (made up) pays a supplier.</p>
      <ul>
        <li><b>Pam</b> drafts payments but can't approve them.</li>
        <li><b>Ana</b> and <b>Ben</b> approve, each on their own device. Every payment needs two approvals.</li>
        <li><b>Cy</b>, the owner, sets up the shared vault. <b>Safe</b> is the cold-backup key.</li>
      </ul>
      <div class="story-foot">
        <span class="muted">Six steps, a few minutes.</span>
        {onHide && <button class="ghost small" onClick={onHide}>Hide the story</button>}
      </div>
    </section>
  );
}

function Guide({ world, persona, auditSeen, deviceOpen, become }: { world: World; persona: Persona; auditSeen: boolean; deviceOpen: boolean; become: (name: string, to?: string) => void }) {
  const pr = world.progress;
  const pay = pr.proposalId ? `#/p/${pr.proposalId}` : '#/';
  const confirmed = pr.proposalState === 'CONFIRMED';
  const [introSeen, setIntroSeen] = useState(pref.get('introSeen') === '1');
  const [said, setSaid] = useState('');
  const guideTitle = useRef<HTMLDivElement>(null);
  const finaleTitle = useRef<HTMLHeadingElement>(null);

  // The explanation's fingerprint (explanationHash), from the same route the console's payment page reads.
  const [fp, setFp] = useState<{ id: string; hash: string } | null>(null);
  useEffect(() => {
    const id = pr.proposalId;
    if (!id) return;
    let live = true;
    void api<{ explanationHash?: string }>({ method: 'GET', path: `/v1/orgs/${world.orgId}/proposals/${id}`, persona: persona.personId, from: 'shell' }).then(
      (p) => void (live && p.explanationHash && setFp({ id, hash: p.explanationHash })),
      () => undefined, // the callout reads fine without the number
    );
    return () => void (live = false);
  }, [world.orgId, pr.proposalId]);
  const fingerprint = fp && fp.id === pr.proposalId ? fp.hash.slice(0, 8) : '';

  // where: the pane with the step's action ('either': the console, or the device once a request is open on it).
  const steps: { who: string; to: string; title: string; done: boolean; where: 'console' | 'device' | 'either'; body: preact.ComponentChildren }[] = [
    {
      who: 'Ana', to: '#/team', title: 'Ana sets up her phone', done: pr.anaKey, where: 'device',
      body: <p>Ana approves payments from her phone. On the phone panel, create her signing key. The browser makes it so that even this page's code cannot read the private key; only its public half is registered.</p>,
    },
    {
      who: 'Cy', to: '#/vaults', title: 'Cy creates a shared vault', done: pr.vault, where: 'either',
      body: <p>Under <b>Create a new vault</b>, set <b>Safe</b> to <i>Cold backup</i>, click <b>Preview signing rules</b>, then <b>Create vault</b>. Confirm on the panel. The rules are checked against every safety rule before anything touches the (simulated) network.</p>,
    },
    {
      who: 'Pam', to: '#/new', title: 'Pam proposes a payment', done: !!pr.proposalId, where: 'console',
      body: (
        <>
          <p>Pay the supplier, e.g. <b>250</b> XLM, memo <i>Invoice 1042</i>. Pam can draft payments but cannot approve them.</p>
          <p class="copyrow"><span class="mono" data-address={world.supplier.address} title={world.supplier.address}>{short(world.supplier.address)}</span> <CopyButton text={world.supplier.address} /></p>
        </>
      ),
    },
    {
      who: 'Ana', to: pay, title: "Ana's phone checks the bytes, then she signs", done: pr.anaSigned, where: 'either',
      // Pam is looking at the explanation she just caused: point at it. No stronger than checkRound
      // (apps/signer/src/verify.ts): same transaction hash, same explanation hash, or no signature.
      body:
        persona.displayName === 'Pam' ? (
          <div class="callout">
            <span class="label">Explained from the exact bytes</span>
            <p>
              Read <b>What it does</b>. Treasury Console wrote it by decoding the exact transaction bytes, not from Pam's form.
              {fingerprint && <> Its fingerprint, the <b>Explanation hash</b>, starts <span class="mono" data-fingerprint="">{fingerprint}</span>.</>} Ana's phone decodes the same bytes itself and refuses to sign if the fingerprint differs.
            </p>
          </div>
        ) : (
          <p>Read what the payment does, then <b>Review and sign</b>. Her phone decodes the exact transaction bytes itself and refuses to sign if its fingerprint differs from the one the server recorded.</p>
        ),
    },
    {
      who: 'Ben', to: pay, title: 'Ben co-signs', done: confirmed, where: 'either',
      body: (
        <>
          <p class="checked"><span aria-hidden="true">✓ </span>Phone check: same fingerprint{fingerprint && <>, <span class="mono">{fingerprint}</span></>}. Ana signed.</p>
          <p>One approval is not enough: the vault's rules on the network need two. Ben approves on his hardware key and the payment is submitted and confirmed.</p>
        </>
      ),
    },
    {
      who: 'Cy', to: '#/audit', title: 'Cy checks the audit log', done: confirmed && auditSeen, where: 'console',
      body: <p>Every step was recorded in a hash-chained log. The console verifies the chain: changing any past record would break it.</p>,
    },
  ];
  const current = steps.findIndex((s) => !s.done);
  const deviceName = persona.device === 'phone' ? `${persona.displayName}'s phone` : `${persona.displayName}'s hardware key`;

  // Phase changes only, not every refresh: one polite announcement per step finished. The first
  // time the story ends, keyboard focus (and on narrow screens the view) moves to the next steps.
  const lastStep = useRef(current);
  useEffect(() => {
    const was = lastStep.current;
    lastStep.current = current;
    if (current === -1 && pref.get('endSeen') !== '1') {
      pref.set('endSeen', '1');
      finaleTitle.current?.focus({ preventScroll: true });
      if (narrow()) finaleTitle.current?.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' });
      return; // the focused heading is read out instead
    }
    if (was === current) return;
    setSaid(current === -1 ? `All ${steps.length} steps done.` : `Step ${current} of ${steps.length} done. Next: ${steps[current]!.title}.`);
  }, [current]);

  const hideIntro = () => {
    setIntroSeen(true);
    pref.set('introSeen', '1');
    guideTitle.current?.focus({ preventScroll: true }); // its button is gone: keep keyboard focus in the guide
  };

  return (
    <aside class="pane guide" aria-label="Guide">
      <div class="pane-title" id="guide-title" ref={guideTitle} tabIndex={-1}>Guide {current >= 0 && <span class="muted step-count">· step {current + 1} of {steps.length}</span>}</div>
      {!introSeen && !pr.anaKey && <Story onHide={hideIntro} />}
      <ol class="steps">
        {steps.map((s, i) => {
          const toDevice = s.where === 'device' || (s.where === 'either' && deviceOpen);
          return (
            <li key={s.title} class={s.done ? 'done' : i === current ? 'now' : 'later'}>
              <div class="step-head"><span class="dot" aria-hidden="true">{s.done ? '✓' : i + 1}</span><strong>{s.title}</strong></div>
              {i === current && (
                <div class="step-body">
                  {s.body}
                  {persona.displayName === s.who ? (
                    <div class="you">
                      <span class="muted">You are {s.who}.</span>
                      {/* Stacked layouts only (CSS, 1180px and below): the action is in a pane further down. */}
                      <button class="primary jump" onClick={() => jumpTo(toDevice ? 'device-title' : 'console-title')}>
                        Go to {toDevice ? deviceName : 'the console'} <span aria-hidden="true">↓</span>
                      </button>
                    </div>
                  ) : (
                    <button class="primary" onClick={() => become(s.who, s.to)}>Switch to {s.who}</button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ol>
      {current === -1 && (
        <section class="finale" aria-labelledby="finale-title">
          <h3 id="finale-title" ref={finaleTitle} tabIndex={-1}>That's the whole flow</h3>
          <ul>
            <li>The vault's signing rules were enforced by the network, not by this software.</li>
            <li>Approvers signed on their own devices; no key that can move funds was ever held by the service.</li>
            <li>Each device checked the exact bytes against the plain-language explanation before signing.</li>
          </ul>
          <AuditExport orgId={world.orgId} persona={persona} become={become} />
          <div class="next-links">
            <a class="btn primary" href="architecture.html">See how it works</a>
            <a class="btn" href={`${CONTACT}?subject=${encodeURIComponent('Treasury Console demo')}`}>Contact the team</a>
            <a class="btn" href="../">Back to the website</a>
          </div>
          <p class="muted">Try more: as Pam, propose another payment and have Ana reject it on her phone. Or start over.</p>
        </section>
      )}
      <p class="vh" role="status">{said}</p>
    </aside>
  );
}

/** End of the story: save the audit log and check it with verify.html, for roles that may read it. */
function AuditExport({ orgId, persona, become }: { orgId: string; persona: Persona; become: (name: string, to?: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const canRead = AUDIT_READERS.includes(persona.role);
  const download = async () => {
    setBusy(true);
    setMsg('');
    try {
      const { name, count } = await downloadAudit(orgId, persona.personId);
      setMsg(`Download started: ${name} (${count} records). Open it in the verifier.`);
    } catch (e) {
      setMsg(`The export failed: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="export">
      <p><b>Check the record yourself.</b> Download the audit log, then open it in the verifier, which recomputes every hash in your browser. The log is tamper-evident against a head hash you keep.</p>
      <div class="row">
        {canRead ? (
          <button class="small" disabled={busy} onClick={() => void download()}>Download the audit export</button>
        ) : (
          <button class="small" onClick={() => become('Cy', '#/audit')}>Switch to Cy to download it</button>
        )}
        <a class="btn" href="verify.html">Open the verifier</a>
      </div>
      {!canRead && <p class="muted">Only owners, admins and viewers can read the audit log, as in the product.</p>}
      <p class="muted" role="status">{msg}</p>
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [ok, setOk] = useState(false);
  return (
    <button class="ghost small" onClick={() => void navigator.clipboard?.writeText(text).then(() => (setOk(true), setTimeout(() => setOk(false), 1500)))}>
      {ok ? 'Copied' : 'Copy address'}
    </button>
  );
}

// ---------------------------------------------------------------------------------------------

function DeviceHome({ persona, onChange }: { persona: Persona; onChange: () => Promise<void> }) {
  const [key, setKey] = useState<string | null | undefined>(undefined);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (persona.device !== 'phone') return;
    if (persona.simulatedPhone) setKey('simulated');
    else void loadKey().then((k) => setKey(k?.publicKey ?? null), () => setKey(null));
  }, [persona.personId, persona.simulatedPhone]);

  if (persona.device === 'none') return <p class="muted">{persona.displayName} is a preparer: she drafts payments in the console but holds no signing key, so she can never approve one.</p>;
  if (persona.device === 'hardware')
    return <p class="muted">Waiting for a signing request. One appears here when a payment needs {persona.displayName}'s approval{persona.role === 'owner' || persona.role === 'admin' ? ', or when you start a vault setup' : ''}.</p>;

  const create = async () => {
    setBusy(true);
    setMsg('');
    try {
      if (!(await ed25519Supported())) {
        await api({ method: 'POST', path: '/demo/simulated-phone-key', persona: persona.personId, body: {} });
        setMsg('This browser cannot create Ed25519 keys, so the phone key is simulated.');
        setKey('simulated');
      } else {
        const created = await createKey();
        if (!created.nonExtractable) throw new Error('the browser allowed exporting the private key; refusing to use it');
        const proof = await sep53SignInApp(created.key, keyRegistrationMessage(persona.personId, created.key.publicKey));
        await api({ method: 'POST', path: '/v1/signing-keys', persona: persona.personId, body: { publicKey: created.key.publicKey, deviceClass: 'in_app', proof } });
        setKey(created.key.publicKey);
      }
      await onChange();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (key === undefined) return <p class="muted">Loading…</p>;
  return (
    <div class="phone-home">
      {key ? (
        <>
          <div class="banner ok">Signing key ready on this phone.</div>
          {key !== 'simulated' && <p class="mono">{key}</p>}
          <p class="muted">The private key cannot leave this device, not even to this page. A signing request appears here when a payment needs {persona.displayName}'s approval.</p>
        </>
      ) : (
        <>
          <p>No signing key on this phone yet.</p>
          <button class="primary" disabled={busy} onClick={create}>Create my signing key</button>
        </>
      )}
      {msg && <p class="muted">{msg}</p>}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------

/** A simulated hardware wallet: re-decodes the round like the signing page, then its key approves. */
function Hardware({ persona, roundId, ticket, done }: { persona: Persona; roundId: string; ticket: string; done: () => void }) {
  const [check, setCheck] = useState<RoundCheck | null>(null);
  const [state, setState] = useState('');
  const [ok, setOk] = useState(false);
  const [msg, setMsg] = useState<{ cls: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const auth = { authorization: `Bearer ${ticket}` };
  useEffect(() => {
    void api<Parameters<typeof checkRound>[0] & { state: string }>({ method: 'GET', path: `/v1/rounds/${roundId}`, headers: auth }).then(
      (r) => {
        setState(r.state);
        setCheck(checkRound(r));
      },
      (e: Error) => setMsg({ cls: 'stop', text: e.message }),
    );
  }, [roundId, ticket]);
  if (msg && !check) return <div class={`banner ${msg.cls}`}>{msg.text}</div>;
  if (!check) return <p class="muted">Reading the transaction…</p>;
  if (!check.ok) return <div class="banner stop">STOP: this transaction does not match what the console described ({check.reason}). The device refuses to sign.</div>;
  const act = async (path: string, body: unknown, text: (r: { state: string }) => string) => {
    setBusy(true);
    try {
      const r = await api<{ state: string }>({ method: 'POST', path, headers: auth, body });
      setMsg({ cls: 'ok', text: text(r) });
      setState('done');
    } catch (e) {
      setMsg({ cls: 'stop', text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="hw">
      <div class="banner ok">Verified on this device: the transaction is exactly what the console described.</div>
      <h3>What you are signing</h3>
      <ol>{check.local.operations.map((o, i) => <li key={i}>{o.summary}</li>)}</ol>
      {check.local.warnings.map((w) => <div key={w.code} class={`warn ${w.severity}`}>{w.message}</div>)}
      <dl>
        <dt>Maximum fee</dt><dd>{check.local.envelope.maxFee.xlm} XLM</dd>
        <dt>Transaction hash</dt><dd class="mono">{short(check.local.txHash)}</dd>
      </dl>
      {msg && <div class={`banner ${msg.cls}`}>{msg.text}</div>}
      {state === 'open' ? (
        <>
          <label class="check"><input type="checkbox" checked={ok} onChange={(e) => setOk((e.target as HTMLInputElement).checked)} /> <span>I checked the destination and amount and I approve.</span></label>
          <div class="row">
            <button class="primary" disabled={!ok || busy} onClick={() => act('/demo/hardware-sign', { roundId }, (r) => (r.state === 'open' ? 'Signed. Waiting for another approver.' : `Signed. Enough approvals: payment ${r.state}.`))}>Approve on device</button>
            <button disabled={busy} onClick={() => act(`/v1/rounds/${roundId}/reject`, { reason: `rejected by ${persona.displayName} on device` }, () => 'You rejected this payment. The round is closed.')}>Reject</button>
          </div>
        </>
      ) : state !== 'done' ? (
        <p class="muted">This round is {state}; nothing to sign.</p>
      ) : null}
      <button class="ghost small" onClick={done}>Close</button>
    </div>
  );
}

render(<App />, document.getElementById('app')!);
