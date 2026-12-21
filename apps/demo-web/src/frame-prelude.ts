/**
 * Injected first into the demo builds of the real console and signing page. It replaces the
 * network: their `fetch('/v1/…')` calls go to the demo page (and on to the in-browser backend)
 * instead of a server, and `window.open(signing link)` shows the link on the demo's device panel.
 * Nothing else about those apps changes, apart from hiding the console's 'Sign out' (see below).
 * Opened on their own, outside the demo page, they forward to the guided demo.
 */
import { Buffer } from 'buffer';

(globalThis as unknown as { Buffer: typeof Buffer }).Buffer ??= Buffer;

if (window.parent !== window) {
  // "Ready" = the page's first data has arrived and rendered. The demo page uses it to swap a
  // freshly loaded frame in without showing its blank / 'Loading…' states.
  let inflight = 0;
  let answered = 0;
  let readySent = false;
  let readyTimer = 0;
  const post = (msg: Record<string, unknown>) => window.parent.postMessage({ frame: __FRAME__, ...msg }, location.origin);
  const maybeReady = () => {
    if (readySent || inflight > 0 || answered === 0 || document.readyState === 'loading') return;
    clearTimeout(readyTimer);
    readyTimer = window.setTimeout(() => {
      if (readySent || inflight > 0) return;
      readySent = true;
      post({ type: 'demo-ready' });
    }, 60);
  };
  addEventListener('DOMContentLoaded', () => window.setTimeout(() => !readySent && answered === 0 && inflight === 0 && ((readySent = true), post({ type: 'demo-ready' })), 1200));

  const realFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href);
    if (url.origin !== location.origin || !/^\/(v1|demo)\//.test(url.pathname)) return realFetch(input, init);
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => (headers[k] = v));
    const text = typeof init.body === 'string' ? init.body.trim() : '';
    const req = { method: (init.method ?? 'GET').toUpperCase(), path: url.pathname + url.search, headers, body: text ? (JSON.parse(text) as unknown) : {} };
    const ch = new MessageChannel();
    const res = new Promise<{ status: number; body: unknown }>((resolve) => (ch.port1.onmessage = (e) => resolve(e.data as { status: number; body: unknown })));
    inflight++;
    window.parent.postMessage({ type: 'demo-api', frame: __FRAME__, req }, location.origin, [ch.port2]);
    const { status, body } = await res;
    inflight--;
    answered++;
    // Let the page render what it just received before deciding it is ready.
    requestAnimationFrame(() => requestAnimationFrame(maybeReady));
    return new Response(JSON.stringify(body ?? {}), { status, headers: { 'content-type': 'application/json' } });
  };
  window.open = (url?: string | URL) => {
    window.parent.postMessage({ type: 'demo-open', url: String(url ?? '') }, location.origin);
    return null;
  };
  const route = () => post({ type: 'demo-route', hash: location.hash });
  addEventListener('hashchange', route);
  addEventListener('DOMContentLoaded', route);

  // The demo page signs each person in itself, so the console's 'Sign out' would only reload the
  // frame as the same person. Hide it: it is the only button in the header's .who group
  // (apps/console/src/main.tsx). The demo's CSP allows inline styles.
  if (__FRAME__ === 'console') {
    const style = document.createElement('style');
    style.textContent = 'header .who > button { display: none !important; }';
    document.head.append(style);
  }
} else {
  // Opened directly (a search result, an old link): with no demo page around it there is no
  // backend, only a sign-in form that cannot work. Go to the guided demo in the same folder. That
  // page (index.html + shell.js) does not load this file, and a URL that already is its own folder
  // is left alone, so this cannot loop.
  const demo = new URL('./', location.href);
  if (demo.pathname !== location.pathname) location.replace(demo.href);
}
