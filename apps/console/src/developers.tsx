/**
 * Developers: API keys and webhook addresses, for owners and admins.
 *
 * Both are managed from a console session only, never with an API key. A key or a signing secret
 * is shown once, on this screen, right after the server makes it: it is kept in this component's
 * memory until the person closes the box, and never in the address bar or in browser storage.
 *
 * Neither can sign or move money: an API key proposes and reads, a webhook secret signs notices.
 */
import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { visible } from '@stellaros/explainer/text';
import { ApiError, api, when } from './api.js';
import { WEBHOOK_EVENT_NAMES as EVENTS } from './events.js';

interface Who { email: string | null }
interface Msg { cls: 'ok' | 'bad' | 'info'; text: string }
interface ApiKey { id: string; prefix: string; name: string; scopes: string[]; walletIds: string[] | null; createdAt: string; lastUsedAt: string | null; revokedAt: string | null }
interface Vault { walletId: string; purpose: string; address: string }
interface Hook { id: string; url: string; events: string[] | null; createdAt: string; deletedAt: string | null; secretRotatedAt: string | null }
interface Delivery { id: string; eventId: string; eventType: string; status: string; attempts: number; lastStatus: number | null; lastError: string | null; createdAt: string; deliveredAt: string | null; nextAttemptAt: string | null }

const brief = (address: string) => (address.length > 16 ? `${address.slice(0, 6)}…${address.slice(-6)}` : address);

/**
 * What to tell the person when the API refuses. A sign-in older than 15 minutes cannot create a key,
 * add an address or replace a secret: a fresh sign-in link is emailed instead, as on Team.
 */
async function refusal(x: unknown, me: Who, doing: string): Promise<Msg> {
  const code = x instanceof ApiError ? x.code : '';
  if (code === 'STEP_UP_REQUIRED') {
    if (me.email) await api('POST', '/v1/auth/magic-link', { email: me.email }).catch(() => undefined);
    return {
      cls: 'info',
      text: me.email
        ? `For your security, ${doing} needs a fresh sign-in. We emailed you a new sign-in link: open it, then come back here and try again.`
        : `For your security, ${doing} needs a fresh sign-in. Sign out, sign in again, then try again.`,
    };
  }
  return { cls: 'bad', text: (x as Error).message };
}

/** A key or secret, shown once. Closing the box forgets it. */
function ShownOnce({ title, value, note, onClose }: { title: string; value: string; note: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div class="banner ok" data-shown-once style="margin:12px 0 0">
      <strong>{title}</strong>
      <p style="margin:8px 0">Copy it now. It is shown this once and cannot be shown again.</p>
      <input class="mono" readOnly value={value} onFocus={(e) => (e.target as HTMLInputElement).select()} aria-label={title} />
      <div class="row" style="margin-top:8px">
        <button class="primary" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
        <button onClick={onClose}>I have saved it</button>
      </div>
      <p class="muted" style="margin:8px 0 0">{note}</p>
    </div>
  );
}

const Check = ({ checked, onChange, children }: { checked: boolean; onChange: (on: boolean) => void; children: ComponentChildren }) => (
  <label style="display:inline-flex;align-items:center;gap:6px;margin:0 14px 6px 0;font-weight:400">
    <input type="checkbox" style="width:auto" checked={checked} onChange={(e) => onChange((e.target as HTMLInputElement).checked)} />
    <span>{children}</span>
  </label>
);

// ---------------------------------------------------------------------------------------------
function ApiKeys({ orgId, me }: { orgId: string; me: Who }) {
  const [keys, setKeys] = useState<ApiKey[] | null>(null);
  const [vaults, setVaults] = useState<Vault[]>([]);
  const [off, setOff] = useState(false);
  const [msg, setMsg] = useState<Msg | null>(null);
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<{ name: string; key: string } | null>(null);
  const [loadErr, setLoadErr] = useState('');
  const [f, setF] = useState({ name: '', propose: true, read: true, limit: false, vaults: [] as string[] });

  const load = () =>
    api<ApiKey[]>('GET', `/v1/orgs/${orgId}/api-keys`).then(
      (k) => (setKeys(k), setOff(false), setLoadErr('')),
      (x) => (x instanceof ApiError && x.status === 404 ? setOff(true) : setLoadErr((x as Error).message)),
    );
  useEffect(() => {
    setKeys(null);
    setFresh(null);
    setMsg(null);
    void load();
    api<Vault[]>('GET', `/v1/orgs/${orgId}/wallets`).then(setVaults, () => setVaults([]));
  }, [orgId]);

  const scopes = [...(f.propose ? ['propose'] : []), ...(f.read ? ['read'] : [])];
  // Only vaults that are on screen are ever sent, and the limit is off when there is nothing to tick.
  const limited = f.limit && vaults.length > 0;
  const picked = f.vaults.filter((id) => vaults.some((v) => v.walletId === id));
  const ready = f.name.trim().length > 0 && scopes.length > 0 && (!limited || picked.length > 0);
  const create = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ name: string; key: string }>('POST', `/v1/orgs/${orgId}/api-keys`, { name: f.name.trim(), scopes, ...(limited ? { walletIds: picked } : {}) });
      setFresh({ name: r.name, key: r.key });
      setF({ name: '', propose: true, read: true, limit: false, vaults: [] });
      await load();
    } catch (x) {
      setMsg(await refusal(x, me, 'creating an API key'));
    } finally {
      setBusy(false);
    }
  };
  const revoke = async (k: ApiKey) => {
    if (!confirm(visible(`Revoke the API key "${k.name}" (${k.prefix})? It stops working at once and cannot be turned back on.`))) return;
    setMsg(null);
    try {
      await api('POST', `/v1/orgs/${orgId}/api-keys/${k.id}/revoke`);
      setMsg({ cls: 'ok', text: `The key "${k.name}" is revoked.` });
      await load();
    } catch (x) {
      setMsg({ cls: 'bad', text: (x as Error).message });
    }
  };
  const vaultName = (id: string) => {
    const v = vaults.find((w) => w.walletId === id);
    return v ? `${v.purpose} (${brief(v.address)})` : brief(id);
  };

  if (off) return <div class="panel"><h2 style="margin-top:0">API keys</h2><p class="muted">API keys are not turned on on this server.</p></div>;
  return (
    <div class="panel" data-panel="api-keys">
      <h2 style="margin-top:0">API keys</h2>
      <p class="muted">
        A key lets your own software propose payments and read them. It can never sign, approve or submit a payment, and it cannot manage keys, webhooks, people or vaults. It acts as you, with your role. An organisation can have 10 active keys.
      </p>
      {msg && <div class={`banner ${msg.cls}`}>{msg.text}</div>}
      {loadErr && <div class="banner bad">The list could not be loaded: {loadErr} <button onClick={() => void load()}>Try again</button></div>}
      {fresh && <ShownOnce key={fresh.key} title={`API key "${fresh.name}"`} value={fresh.key} note="Send it as the header Authorization: Bearer <key>. Only a hash of it is stored on the server. If you lose it, revoke it and create another." onClose={() => setFresh(null)} />}
      {keys === null ? (
        loadErr ? null : <p class="muted">Loading…</p>
      ) : keys.length === 0 ? (
        <p class="muted">No API keys yet.</p>
      ) : (
        <table style="margin-top:8px">
          <thead><tr><th>Name</th><th>Starts with</th><th>Can</th><th class="hide-sm">Vaults</th><th class="hide-sm">Last used</th><th /></tr></thead>
          <tbody>
            {keys.map((k) => (
              <tr key={k.id}>
                <td>{k.name}</td>
                <td class="mono">{k.prefix}</td>
                <td>{k.scopes.join(' + ')}</td>
                <td class="hide-sm">{k.walletIds ? k.walletIds.map(vaultName).join(', ') : 'every vault'}</td>
                <td class="muted hide-sm">{k.lastUsedAt ? when(k.lastUsedAt) : 'never'}</td>
                <td>{k.revokedAt ? <span class="pill" title={when(k.revokedAt)}>revoked</span> : <button onClick={() => void revoke(k)}>Revoke</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <form onSubmit={create} style="margin-top:16px">
        <h3 style="margin:0 0 8px">Create a key</h3>
        <label>Name<input value={f.name} maxLength={80} placeholder="Payroll system" onInput={(e) => setF({ ...f, name: (e.target as HTMLInputElement).value })} /></label>
        <div style="margin-top:10px">
          <Check checked={f.propose} onChange={(on) => setF({ ...f, propose: on })}>Propose payments</Check>
          <Check checked={f.read} onChange={(on) => setF({ ...f, read: on })}>Read payments, vaults and the audit log</Check>
        </div>
        {vaults.length > 0 && (
          <div>
            <Check checked={f.limit} onChange={(on) => setF({ ...f, limit: on })}>Limit it to some vaults</Check>
            {f.limit && (
              <div style="margin:4px 0 0 22px">
                {vaults.map((v) => (
                  <Check key={v.walletId} checked={f.vaults.includes(v.walletId)} onChange={(on) => setF({ ...f, vaults: on ? [...f.vaults, v.walletId] : f.vaults.filter((id) => id !== v.walletId) })}>
                    {v.purpose} <span class="mono">{brief(v.address)}</span>
                  </Check>
                ))}
                <p class="muted" style="margin:0">A key limited to some vaults cannot read the audit log, which covers the whole organisation.</p>
              </div>
            )}
          </div>
        )}
        <div class="row" style="margin-top:10px"><button class="primary" disabled={busy || !ready || !!fresh}>Create API key</button></div>
        {fresh && <p class="muted" style="margin:6px 0 0">Save the key shown above and close its box before creating another.</p>}
      </form>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
function Deliveries({ orgId, id, reload }: { orgId: string; id: string; reload: number }) {
  const [rows, setRows] = useState<Delivery[] | null>(null);
  const [err, setErr] = useState('');
  const load = () => api<Delivery[]>('GET', `/v1/orgs/${orgId}/webhooks/${id}/deliveries`).then((r) => (setRows(r), setErr('')), (x) => setErr((x as Error).message));
  useEffect(() => void load(), [orgId, id, reload]);
  if (!rows) return err ? <div class="banner bad">{err} <button onClick={() => void load()}>Try again</button></div> : <p class="muted">Loading…</p>;
  const outcome = (d: Delivery) =>
    d.status === 'delivered' ? `delivered${d.lastStatus ? ` (${d.lastStatus})` : ''}` : d.status === 'pending' ? (d.attempts ? `retrying: ${d.lastError ?? 'no answer'}` : 'waiting') : d.status === 'failed' ? `given up: ${d.lastError ?? 'no answer'}` : 'cancelled';
  return (
    <div data-deliveries style="margin:8px 0">
      <div class="row" style="justify-content:space-between"><strong>Latest deliveries</strong><button onClick={() => void load()}>Refresh</button></div>
      {err && <div class="banner bad">{err}</div>}
      {rows.length === 0 ? (
        <p class="muted">Nothing has been sent to this address yet.</p>
      ) : (
        <table>
          <thead><tr><th>Event</th><th>Result</th><th>Attempts</th><th class="hide-sm">Queued</th><th class="hide-sm">Next attempt</th></tr></thead>
          <tbody>
            {rows.map((d) => (
              <tr key={d.id}>
                <td>{d.eventType}</td>
                <td>{outcome(d)}</td>
                <td>{d.attempts}</td>
                <td class="muted hide-sm">{when(d.createdAt)}</td>
                <td class="muted hide-sm">{d.nextAttemptAt ? when(d.nextAttemptAt) : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p class="muted" style="margin:6px 0 0">The latest 50. A delivery is tried up to 8 times over about 21 hours; finished ones are deleted after 30 days.</p>
    </div>
  );
}

function Webhooks({ orgId, me }: { orgId: string; me: Who }) {
  const [hooks, setHooks] = useState<Hook[] | null>(null);
  const [off, setOff] = useState(false);
  const [msg, setMsg] = useState<Msg | null>(null);
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<{ title: string; secret: string } | null>(null);
  const [open, setOpen] = useState('');
  const [reload, setReload] = useState(0);
  const [loadErr, setLoadErr] = useState('');
  const [f, setF] = useState({ url: '', all: true, events: [] as string[] });

  const load = () =>
    api<Hook[]>('GET', `/v1/orgs/${orgId}/webhooks`).then(
      (h) => (setHooks(h), setOff(false), setLoadErr('')),
      (x) => (x instanceof ApiError && x.status === 404 ? setOff(true) : setLoadErr((x as Error).message)),
    );
  useEffect(() => {
    setHooks(null);
    setFresh(null);
    setMsg(null);
    setOpen('');
    void load();
  }, [orgId]);

  const ready = f.url.trim().length >= 10 && (f.all || f.events.length > 0);
  const add = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ url: string; secret: string }>('POST', `/v1/orgs/${orgId}/webhooks`, { url: f.url.trim(), ...(f.all ? {} : { events: f.events }) });
      setFresh({ title: `Signing secret for ${r.url}`, secret: r.secret });
      setF({ url: '', all: true, events: [] });
      await load();
    } catch (x) {
      setMsg(await refusal(x, me, 'adding a webhook address'));
    } finally {
      setBusy(false);
    }
  };
  const host = (h: Hook) => {
    try {
      return new URL(h.url).host;
    } catch {
      return h.url;
    }
  };
  const act = async (fn: () => Promise<Msg | null>) => {
    setMsg(null);
    try {
      const m = await fn();
      if (m) setMsg(m);
      await load();
    } catch (x) {
      setMsg({ cls: 'bad', text: (x as Error).message });
    }
  };
  const test = (h: Hook) =>
    act(async () => {
      await api('POST', `/v1/orgs/${orgId}/webhooks/${h.id}/test`);
      setOpen(h.id);
      setReload((n) => n + 1);
      return { cls: 'ok', text: `A test event is queued for ${host(h)}. It is listed under its deliveries; press Refresh there to see the result.` };
    });
  const remove = (h: Hook) => {
    if (!confirm(`Delete the webhook address at ${host(h)}? Nothing more is sent to it, and what is still waiting is cancelled.`)) return;
    void act(async () => {
      await api('POST', `/v1/orgs/${orgId}/webhooks/${h.id}/delete`);
      return { cls: 'ok', text: `The address at ${host(h)} is deleted.` };
    });
  };
  const rotate = async (h: Hook) => {
    if (!confirm(`Replace the signing secret of ${host(h)}? It changes at once: your server refuses what arrives until it has the new secret. Those deliveries are retried, within the usual 8 attempts.`)) return;
    setMsg(null);
    try {
      const r = await api<{ secret: string }>('POST', `/v1/orgs/${orgId}/webhooks/${h.id}/rotate-secret`);
      setFresh({ title: `New signing secret for ${h.url}`, secret: r.secret });
      await load();
    } catch (x) {
      setMsg(await refusal(x, me, 'replacing a signing secret'));
    }
  };

  if (off) return <div class="panel"><h2 style="margin-top:0">Webhooks</h2><p class="muted">Webhooks are not turned on on this server.</p></div>;
  const live = (hooks ?? []).filter((h) => !h.deletedAt);
  const gone = (hooks ?? []).filter((h) => h.deletedAt);
  return (
    <div class="panel" data-panel="webhooks">
      <h2 style="margin-top:0">Webhooks</h2>
      <p class="muted">
        The server calls your https address when a payment is proposed, a signing round is opened, a signature is added, and when a round is submitted, confirmed, failed, rejected, cancelled, expired or goes stale. A notice carries ids, states and hashes: no amounts, destinations, memos, names or emails. Each one is signed with a secret that belongs to the address. An organisation can have 5 addresses.
      </p>
      {msg && <div class={`banner ${msg.cls}`}>{msg.text}</div>}
      {loadErr && <div class="banner bad">The list could not be loaded: {loadErr} <button onClick={() => void load()}>Try again</button></div>}
      {fresh && <ShownOnce key={fresh.secret} title={fresh.title} value={fresh.secret} note="Your server uses it to check the signature on every notice. It signs notices only: it is not a Stellar key and can sign no transaction. The server does not store it." onClose={() => setFresh(null)} />}
      {hooks === null ? (
        loadErr ? null : <p class="muted">Loading…</p>
      ) : live.length === 0 ? (
        <p class="muted">No webhook addresses yet.</p>
      ) : (
        live.map((h) => (
          <div key={h.id} data-hook={h.id} style="border-top:1px solid var(--line, #2a2f3a);padding:12px 0">
            <div class="mono" style="word-break:break-all">{h.url}</div>
            <p class="muted" style="margin:4px 0 8px">
              {h.events ? h.events.join(', ') : 'Every event'} · added {when(h.createdAt)}
              {h.secretRotatedAt ? ` · secret replaced ${when(h.secretRotatedAt)}` : ''}
            </p>
            <div class="row">
              <button onClick={() => void test(h)}>Send a test event</button>
              <button onClick={() => setOpen(open === h.id ? '' : h.id)}>{open === h.id ? 'Hide deliveries' : 'Deliveries'}</button>
              <button disabled={!!fresh} title={fresh ? 'Save the secret shown above first' : undefined} onClick={() => void rotate(h)}>Replace secret</button>
              <button onClick={() => remove(h)}>Delete</button>
            </div>
            {open === h.id && <Deliveries orgId={orgId} id={h.id} reload={reload} />}
          </div>
        ))
      )}
      {gone.length > 0 && <p class="muted" style="margin-top:8px">Deleted: {gone.map((h) => `${host(h)} (${when(h.deletedAt!)})`).join(', ')}.</p>}
      <form onSubmit={add} style="margin-top:16px">
        <h3 style="margin:0 0 8px">Add an address</h3>
        <label>Address<input value={f.url} maxLength={2000} placeholder="https://hooks.example.com/payments" onInput={(e) => setF({ ...f, url: (e.target as HTMLInputElement).value })} /></label>
        <p class="muted" style="margin:4px 0 8px">A public https host name. It hears only what happens from now on.</p>
        <Check checked={f.all} onChange={(on) => setF({ ...f, all: on })}>Every event</Check>
        {!f.all && (
          <div style="margin:4px 0 0 22px">
            {EVENTS.map((ev) => (
              <Check key={ev} checked={f.events.includes(ev)} onChange={(on) => setF({ ...f, events: on ? [...f.events, ev] : f.events.filter((x) => x !== ev) })}>
                <span class="mono">{ev}</span>
              </Check>
            ))}
          </div>
        )}
        <div class="row" style="margin-top:10px"><button class="primary" disabled={busy || !ready || !!fresh}>Add webhook address</button></div>
        {fresh && <p class="muted" style="margin:6px 0 0">Save the secret shown above and close its box before adding another address.</p>}
      </form>
    </div>
  );
}

export function Developers({ orgId, me }: { orgId: string; me: Who }) {
  return (
    <>
      <h1>Developers</h1>
      <p class="muted">Organisation id, the <span class="mono">orgId</span> in every API address: <span class="mono" data-org-id>{orgId}</span></p>
      <ApiKeys orgId={orgId} me={me} />
      <Webhooks orgId={orgId} me={me} />
    </>
  );
}
