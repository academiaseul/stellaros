/**
 * Team console (strategy §16.4): workflow-first, split by audience. Actions before balances.
 * Same-origin with the API: the session is an HttpOnly cookie this code never sees.
 * Signing never happens here. "Review and sign" opens the separate signing origin with a
 * one-round, 15-minute ticket in the URL fragment.
 */
import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';

// ---------------------------------------------------------------------------------------------
type Role = 'owner' | 'admin' | 'approver' | 'preparer' | 'viewer' | 'developer';
interface Me {
  personId: string; displayName: string; email: string | null; orgs: { orgId: string; name: string; role: Role; network: string }[];
  /** Whether this server emails new-key alerts (false with the log mailer, and in the browser demo). */
  keyAlertsEmailed?: boolean;
}
interface ProposalRow {
  proposalId: string; state: string; createdAt: string; vault: string; amount: string | null; asset: string | null; destination: string | null; memo: string | null;
  roundId: string | null; roundState: string | null; signatures: number; needsMe: boolean;
}
/**
 * A vault as GET /v1/orgs/:orgId/wallets lists it. `status` is checked again with today's rules
 * (the signer roles it was added with, each key's holder and device class today); `importedStatus` is what it
 * was when added. `reliesOnDeclared`: names of the cold-backup key holders whose declared, unverified
 * hardware is the only reason the vault passes rule C5 (ADR 023, D1).
 */
interface Wallet {
  walletId: string; purpose: string; address: string; status: string; importedStatus: string; thresholds: { low: number; medium: number; high: number };
  signers: { key: string; weight: number; displayName: string | null; deviceClass: string | null; declared: boolean }[];
  findings: { rule: string; severity: string; message: string }[]; unknownKeys: string[]; reliesOnDeclared: string[];
}
/** A registered signing key, as GET /v1/orgs/:orgId/members lists it (code = the 16-character key code). */
interface KeyInfo { publicKey: string; code: string; deviceClass: string; declared: boolean; registeredVia: string; createdAt: string }
interface Member { personId: string; displayName: string; email: string | null; role: Role; signingKeys: string[]; keys: KeyInfo[] }
interface Warning { code: string; severity: 'info' | 'caution' | 'danger'; message: string; opIndex?: number }
interface Explanation { operations: { summary: string; threshold: string }[]; warnings: Warning[]; completeness: string; envelope: { memo: { type: string; value?: string }; maxFee: { xlm: string }; preconditions: { maxTime?: string } } }

class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
async function api<T>(method: 'GET' | 'POST', path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const res = await fetch(path, { method, credentials: 'same-origin', headers: { 'content-type': 'application/json', ...headers }, ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}) });
  const data = (await res.json().catch(() => ({}))) as T & { error?: { code: string; message: string } };
  if (!res.ok) throw new ApiError(res.status, data.error?.code ?? 'HTTP', data.error?.message ?? `HTTP ${res.status}`);
  return data;
}

const SIGNER = document.querySelector<HTMLMetaElement>('meta[name="signer-origin"]')?.content ?? '';
/** Roles that can sign or reject a payment, and so get a signing ticket from the API. */
const SIGNING_ROLES: Role[] = ['owner', 'admin', 'approver'];
const short = (a: string | null) => (a && a.length > 16 ? `${a.slice(0, 6)}…${a.slice(-6)}` : (a ?? ''));
const when = (iso: string) => new Date(iso).toLocaleString();
/**
 * Keys are registered on the signing page with a one-time link from the Team page (ADR 023). The
 * public browser demo (signer origin "demo") creates keys on its own device panel instead, so the
 * button is hidden there, and wherever no signing page is configured.
 */
const CAN_REGISTER_HERE = SIGNER !== '' && SIGNER !== 'demo';
/** The public browser demo: one visitor plays every person, so person-to-person checks make no sense there. */
const IN_DEMO = SIGNER === 'demo';
/** Red, for hardware a person only declared (ADR 023, D1). */
const Declared = () => <strong style="color:var(--danger)">declared hardware, NOT verified</strong>;

/** The device class in plain words (the same words as the signing page and the alert emails). */
function deviceInWords(device: string): string {
  switch (device) {
    case 'in_app': return 'in-app key';
    case 'external_wallet': return 'Freighter or other wallet';
    // The public demo's hardware keys are simulated in the browser: say so there.
    case 'ledger': return IN_DEMO ? 'Ledger (simulated)' : 'Ledger';
    case 'hardware_other': return IN_DEMO ? 'hardware key (simulated)' : 'hardware key';
    default: return device;
  }
}
/** Hardware the person only declared (pilot switch, ADR 023 D1) is always shown in red. */
function KeyType({ k }: { k: KeyInfo }) {
  return k.declared ? <Declared /> : <span>{deviceInWords(k.deviceClass)}</span>;
}
/** Registered in the last 24 hours: compare its key code with the person before trusting it. */
const isNew = (k: KeyInfo) => Date.now() - Date.parse(k.createdAt) < 24 * 3600_000;
// Not class "warn": that is also the console's warning-block class (left border, padding).
const NewFlag = ({ k }: { k: KeyInfo }) => (isNew(k) ? <span class="pill" style="color:var(--caution);border-color:var(--caution)" title="Registered in the last 24 hours">new</span> : null);

function useHashRoute(): string {
  const [h, setH] = useState(location.hash || '#/');
  useEffect(() => {
    const on = () => setH(location.hash || '#/');
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  return h;
}

function StatePill({ state, needsMe }: { state: string; needsMe?: boolean }) {
  if (needsMe) return <span class="pill me">Needs your approval</span>;
  const cls = state === 'CONFIRMED' ? 'ok' : ['BLOCKED', 'REJECTED', 'FAILED_ONCHAIN', 'EXPIRED'].includes(state) ? 'bad' : state === 'SIGNING' || state === 'STALE' ? 'warn' : '';
  return <span class={`pill ${cls}`}>{state.replace(/_/g, ' ').toLowerCase()}</span>;
}

// ---------------------------------------------------------------------------------------------
function Login() {
  const [email, setEmail] = useState('');
  const [msg, setMsg] = useState<{ cls: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div class="center panel">
      <h1>Sign in</h1>
      <p class="muted">We email you a one-time sign-in link. No passwords. Signing payments always happens separately, on your own device.</p>
      {msg && <div class={`banner ${msg.cls}`}>{msg.text}</div>}
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            const r = await api<{ status: string }>('POST', '/v1/auth/magic-link', { email });
            setMsg({ cls: 'ok', text: r.status });
          } catch (err) {
            setMsg({ cls: 'bad', text: (err as Error).message });
          } finally {
            setBusy(false);
          }
        }}
      >
        <label for="email">Work email</label>
        <input id="email" type="email" required autocomplete="email" value={email} onInput={(e) => setEmail((e.target as HTMLInputElement).value)} />
        <div class="row" style="margin-top:14px"><button class="primary" disabled={busy}>Email me a sign-in link</button></div>
      </form>
    </div>
  );
}

async function completeLoginFromLink(): Promise<string | null> {
  const token = new URLSearchParams(location.hash.slice(1)).get('token');
  if (location.pathname !== '/login' || !token) return null;
  history.replaceState(null, '', '/'); // drop the token from the address bar and history
  try {
    await api('POST', '/v1/auth/verify', { token });
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

// ---------------------------------------------------------------------------------------------
function Inbox({ orgId }: { orgId: string }) {
  const [rows, setRows] = useState<ProposalRow[] | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    api<ProposalRow[]>('GET', `/v1/orgs/${orgId}/proposals`).then(setRows, (e) => setErr((e as Error).message));
  }, [orgId]);
  if (err) return <div class="banner bad">{err}</div>;
  if (!rows) return <p class="muted">Loading…</p>;
  const mine = rows.filter((r) => r.needsMe);
  const Table = ({ list }: { list: ProposalRow[] }) => (
    <table>
      <thead><tr><th>Payment</th><th class="hide-sm">To</th><th>Status</th><th class="hide-sm">Created</th></tr></thead>
      <tbody>
        {list.map((r) => (
          <tr class="click" key={r.proposalId} onClick={() => (location.hash = `#/p/${r.proposalId}`)}>
            <td><strong>{r.amount} {r.asset}</strong>{r.memo && <div class="muted">{r.memo}</div>}</td>
            <td class="mono hide-sm">{short(r.destination)}</td>
            <td><StatePill state={r.state} needsMe={r.needsMe} /></td>
            <td class="muted hide-sm">{when(r.createdAt)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
  return (
    <>
      <h1>Inbox</h1>
      <div class="panel">
        <h2>Waiting for your approval ({mine.length})</h2>
        {mine.length ? <Table list={mine} /> : <p class="muted">Nothing needs your signature right now.</p>}
      </div>
      <div class="panel">
        <h2>Recent payments</h2>
        {rows.length ? <Table list={rows} /> : <p class="muted">No payments yet. <a href="#/new">Propose one</a>.</p>}
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------------------------
function ProposalDetail({ orgId, id, role }: { orgId: string; id: string; role: Role }) {
  const [p, setP] = useState<{ state: string; explanation?: Explanation; explanationHash?: string; roundId: string | null; roundState: string | null } | null>(null);
  const [err, setErr] = useState('');
  const [signErr, setSignErr] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () => api<typeof p & object>('GET', `/v1/orgs/${orgId}/proposals/${id}`).then(setP, (e) => setErr((e as Error).message));
  useEffect(() => void load(), [orgId, id]);
  if (err) return <div class="banner bad">{err}</div>;
  if (!p) return <p class="muted">Loading…</p>;
  const e = p.explanation;
  const canSign = SIGNING_ROLES.includes(role);
  const openSigner = async () => {
    setBusy(true);
    setSignErr('');
    try {
      const t = await api<{ ticket: string }>('POST', `/v1/rounds/${p.roundId}/ticket`);
      // Ticket travels in the fragment: never sent to any server, never logged.
      window.open(`${SIGNER}/#round=${encodeURIComponent(p.roundId!)}&ticket=${encodeURIComponent(t.ticket)}`, '_blank', 'noopener');
    } catch (x) {
      // 403: the role changed since this page loaded (only owners, admins and approvers can sign).
      if (x instanceof ApiError && x.status === 403 && (x.code === 'FORBIDDEN' || x.code === 'NOT_A_MEMBER'))
        setSignErr('Your role in this organisation can no longer approve payments. Reload the page; ask an owner or admin if this is wrong.');
      else if (x instanceof ApiError && x.status === 401) setSignErr('Your session has ended. Sign in again, then reopen this payment.');
      else setSignErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <p><a href="#/">← Inbox</a></p>
      <h1>Payment <StatePill state={p.state} /></h1>
      {e && (
        <>
          <div class="panel">
            <h2>What it does</h2>
            <ol>{e.operations.map((o, i) => <li key={i}>{o.summary}</li>)}</ol>
            <dl style="margin-top:10px">
              <dt>Memo</dt><dd>{e.envelope.memo.type === 'none' ? 'none' : e.envelope.memo.value}</dd>
              <dt>Maximum fee</dt><dd>{e.envelope.maxFee.xlm} XLM</dd>
              <dt>Valid until</dt><dd>{e.envelope.preconditions.maxTime ?? 'never expires'}</dd>
              <dt>Explanation hash</dt><dd class="mono">{p.explanationHash}</dd>
            </dl>
          </div>
          <div class="panel">
            <h2>Warnings</h2>
            {e.warnings.length ? e.warnings.map((w) => <div class={`warn ${w.severity}`} key={w.code + (w.opIndex ?? '')}>{w.message}</div>) : <p class="muted">None.</p>}
          </div>
        </>
      )}
      {p.roundState === 'open' && !canSign && (
        <div class="panel muted">Waiting for approvers to sign. Your role ({role}) can {role === 'preparer' ? 'prepare' : 'view'} payments but not approve them.</div>
      )}
      {p.roundState === 'open' && canSign && (
        <div class="panel">
          <h2>Approve</h2>
          <p class="muted">Signing opens on a separate, locked-down page that re-checks this transaction on your device before you sign.</p>
          {signErr && <div class="banner bad">{signErr}</div>}
          <div class="row"><button class="primary" disabled={busy || !SIGNER} onClick={openSigner}>Review and sign</button><button onClick={load}>Refresh status</button></div>
        </div>
      )}
      {p.roundState === 'open' && (role === 'owner' || role === 'admin') && <StopPayment roundId={p.roundId!} validUntil={e?.envelope.preconditions.maxTime} onStopped={load} />}
      {p.roundState && p.roundState !== 'open' && <RoundOutcome roundState={p.roundState} />}
    </>
  );
}

/** Owners and admins can stop a payment while approvals are being collected (POST /v1/rounds/:id/cancel). */
function StopPayment({ roundId, validUntil, onStopped }: { roundId: string; validUntil: string | undefined; onStopped: () => void }) {
  const [asking, setAsking] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const stop = async () => {
    setBusy(true);
    setErr('');
    try {
      await api('POST', `/v1/rounds/${roundId}/cancel`, reason.trim() ? { reason: reason.trim() } : {});
      onStopped();
    } catch (x) {
      // 409: it was signed, rejected, stopped or expired in the meantime.
      setErr(x instanceof ApiError && x.code === 'ROUND_NOT_OPEN' ? 'This payment is no longer collecting approvals. Refresh to see what happened.' : (x as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (!asking)
    return (
      <div class="panel">
        <h2>Stop this payment</h2>
        <p class="muted">As an owner or admin you can stop this payment while approvals are still being collected.</p>
        <div class="row"><button onClick={() => setAsking(true)}>Stop this payment</button></div>
      </div>
    );
  return (
    <div class="panel">
      <h2>Stop this payment?</h2>
      <p>The console will not submit it, and it cannot collect more approvals. Approvals already given stay stored only in the console, as a record; they are not deleted.</p>
      <p>The signed transaction itself stays technically valid until its time limit{validUntil ? ` (${when(validUntil)})` : ''}, then the network refuses it for good.</p>
      {err && <div class="banner bad">{err}</div>}
      <label for="stop-reason">Reason (optional, kept in the audit log)</label>
      <input id="stop-reason" maxLength={500} value={reason} onInput={(ev) => setReason((ev.target as HTMLInputElement).value)} />
      <div class="row" style="margin-top:14px">
        <button class="primary" disabled={busy} onClick={stop}>Yes, stop this payment</button>
        <button disabled={busy} onClick={() => setAsking(false)}>Keep it</button>
      </div>
    </div>
  );
}

/** What happened to the signing round, in plain words. */
function RoundOutcome({ roundState }: { roundState: string }) {
  const text: Record<string, [cls: string, msg: string]> = {
    threshold_met: ['info', 'Enough approvers have signed. The payment is being sent to the network.'],
    submitted: ['info', 'Sent to the network. Waiting for the ledger to show the result; refresh this page to check.'],
    confirmed: ['ok', 'Confirmed on the ledger. The payment went through.'],
    failed: ['bad', 'The network did not carry out this payment. If it reached the ledger, the network fee was charged.'],
    rejected: ['bad', 'An approver rejected this payment. It was never sent.'],
    cancelled: ['bad', 'An owner or admin stopped this payment. The console will not send it, and the transaction stops being valid at its time limit.'],
    expired: ['bad', 'Expired: its time limit passed before it could be carried out, and the network never applied it. Nothing was paid. Propose it again if it is still needed.'],
    stale: ['bad', 'This payment can no longer go through: another transaction on this vault used its place in the sequence first. Before proposing it again, check the vault’s recent activity to make sure it was not paid.'],
  };
  const [cls, msg] = text[roundState] ?? ['info', `Status: ${roundState.replace(/_/g, ' ')}.`];
  return <div class={`banner ${cls}`}>{msg}</div>;
}

// ---------------------------------------------------------------------------------------------
function NewPayment({ orgId }: { orgId: string }) {
  const [wallets, setWallets] = useState<Wallet[]>([]);
  const [f, setF] = useState({ walletId: '', destination: '', code: 'XLM', issuer: '', amount: '', memo: '' });
  const [msg, setMsg] = useState<{ cls: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<Wallet[]>('GET', `/v1/orgs/${orgId}/wallets`).then((w) => {
      const active = w.filter((x) => x.status === 'active');
      setWallets(active);
      if (active[0]) setF((s) => ({ ...s, walletId: active[0]!.walletId }));
    });
  }, [orgId]);
  const set = (k: keyof typeof f) => (e: Event) => setF({ ...f, [k]: (e.target as HTMLInputElement).value });
  return (
    <>
      <h1>New payment</h1>
      {msg && <div class={`banner ${msg.cls}`}>{msg.text}</div>}
      <form
        class="panel"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            const r = await api<{ proposalId: string }>(
              'POST',
              `/v1/orgs/${orgId}/proposals`,
              { walletId: f.walletId, destination: f.destination.trim(), asset: f.code === 'XLM' ? { code: 'XLM' } : { code: f.code.trim(), issuer: f.issuer.trim() }, amount: f.amount.trim(), ...(f.memo ? { memo: f.memo } : {}) },
              { 'idempotency-key': crypto.randomUUID() },
            );
            location.hash = `#/p/${r.proposalId}`;
          } catch (x) {
            setMsg({ cls: 'bad', text: (x as Error).message });
          } finally {
            setBusy(false);
          }
        }}
      >
        <label for="w">From vault</label>
        <select id="w" value={f.walletId} onChange={set('walletId')} required>
          {wallets.map((w) => <option value={w.walletId} key={w.walletId}>{w.purpose} · {short(w.address)}</option>)}
        </select>
        {!wallets.length && <p class="muted">No active vault yet. <a href="#/vaults">Add one</a>.</p>}
        <label for="d">Destination address (G… or M…)</label>
        <input id="d" class="mono" required value={f.destination} onInput={set('destination')} placeholder="Check every character" />
        <div class="row">
          <div style="flex:1;min-width:140px"><label for="c">Asset code</label><input id="c" value={f.code} onInput={set('code')} /></div>
          {f.code !== 'XLM' && <div style="flex:3;min-width:220px"><label for="i">Issuer (G…)</label><input id="i" class="mono" value={f.issuer} onInput={set('issuer')} required /></div>}
        </div>
        <label for="a">Amount</label>
        <input id="a" inputMode="decimal" required value={f.amount} onInput={set('amount')} placeholder="e.g. 1250.50 (up to 7 decimals)" />
        <label for="m">Memo (optional, max 28 bytes)</label>
        <input id="m" maxLength={28} value={f.memo} onInput={set('memo')} />
        <p class="muted">Creating a proposal moves nothing. Approvers review and sign it on their own devices.</p>
        <div class="row"><button class="primary" disabled={busy || !f.walletId}>Create proposal</button></div>
      </form>
    </>
  );
}

// ---------------------------------------------------------------------------------------------
function Vaults({ orgId, role }: { orgId: string; role: Role }) {
  const [wallets, setWallets] = useState<Wallet[] | null>(null);
  const [addr, setAddr] = useState('');
  const [purpose, setPurpose] = useState('operating');
  const [msg, setMsg] = useState<{ cls: string; text: string } | null>(null);
  const load = () => api<Wallet[]>('GET', `/v1/orgs/${orgId}/wallets`).then(setWallets, (e) => setMsg({ cls: 'bad', text: (e as Error).message }));
  useEffect(() => void load(), [orgId]);
  return (
    <>
      <h1>Vaults</h1>
      {msg && <div class={`banner ${msg.cls}`}>{msg.text}</div>}
      {(wallets ?? []).map((w) => (
        <div class="panel" key={w.walletId}>
          <div class="row">
            <h2 style="margin:0">{w.purpose}</h2>
            {w.status !== 'active' ? (
              <span class="pill bad">read-only: fix signer setup</span>
            ) : w.reliesOnDeclared.length ? (
              <span class="pill" style="color:var(--danger);border-color:var(--danger)">safety checks pass only on declared hardware</span>
            ) : (
              <span class="pill ok">safety checks pass</span>
            )}
          </div>
          <p class="mono">{w.address}</p>
          <dl>
            <dt>Payments need</dt><dd>weight {w.thresholds.medium}</dd>
            <dt>Signer changes need</dt><dd>weight {w.thresholds.high}</dd>
            <dt>Signers</dt>
            <dd>
              {w.signers.map((s) => (
                <div key={s.key}>
                  {s.displayName ? `${s.displayName} · ` : ''}<span class="mono">{short(s.key)}</span> (weight {s.weight}){s.declared ? <> · <Declared /></> : s.deviceClass ? ` · ${deviceInWords(s.deviceClass)}` : ''}
                </div>
              ))}
            </dd>
          </dl>
          {w.status === 'active' && w.reliesOnDeclared.length > 0 && (
            <div class="warn danger">Rule C5 (hardware cold backup) passes only because {w.reliesOnDeclared.join(', ')} declared their key as hardware. Nobody has verified that.</div>
          )}
          {w.status !== 'active' && w.importedStatus === 'active' && (
            <div class="warn danger">This vault passed the safety checks when it was added, but fails them now (see below). New payments from it are refused until its signer setup is fixed.</div>
          )}
          {w.findings.filter((x) => x.severity === 'violation').map((x) => <div class="warn danger" key={x.rule + x.message}>{x.rule}: {x.message}</div>)}
          {w.unknownKeys.length > 0 && <div class="warn caution">{w.unknownKeys.length} signer key(s) are not registered to anyone in this organisation.</div>}
        </div>
      ))}
      {wallets && !wallets.length && <p class="muted">No vaults yet.</p>}
      {(role === 'owner' || role === 'admin') && <CreateVault orgId={orgId} />}
      {(role === 'owner' || role === 'admin') && (
        <form
          class="panel"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              const r = await api<{ status: string }>('POST', `/v1/orgs/${orgId}/wallets/import`, { address: addr.trim(), purpose });
              setMsg({ cls: r.status === 'active' ? 'ok' : 'bad', text: r.status === 'active' ? 'Vault imported; signer setup passes every safety rule.' : 'Vault imported read-only: its signer setup fails a safety rule (see below).' });
              setAddr('');
              void load();
            } catch (x) {
              setMsg({ cls: 'bad', text: (x as Error).message });
            }
          }}
        >
          <h2>Import an existing vault</h2>
          <p class="muted">Importing moves no funds and needs no secret key. We read the account's signers from the network and check them.</p>
          <p class="muted">An imported vault passes the cold-backup rule only if its cold-backup key was already set as a cold backup by Create vault; choosing signer roles when importing is not built yet.</p>
          <label for="va">Vault address (G…)</label>
          <input id="va" class="mono" required value={addr} onInput={(e) => setAddr((e.target as HTMLInputElement).value)} />
          <label for="vp">Purpose</label>
          <select id="vp" value={purpose} onChange={(e) => setPurpose((e.target as HTMLSelectElement).value)}>
            <option value="operating">Operating</option><option value="reserve">Reserve</option><option value="ramp_gateway">Ramp gateway</option>
          </select>
          <div class="row" style="margin-top:12px"><button class="primary">Import vault</button></div>
        </form>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------------------------
type SignerRole = 'approver' | 'owner' | 'admin' | 'cold_backup';
function CreateVault({ orgId }: { orgId: string }) {
  const [members, setMembers] = useState<Member[]>([]);
  const [choice, setChoice] = useState<Record<string, SignerRole | ''>>({});
  const [purpose, setPurpose] = useState('operating');
  const [plan, setPlan] = useState<{ thresholds: { low: number; medium: number; high: number }; tier: string; summary: string[]; signers: { key: string; weight: number; role: string; displayName?: string; declared?: boolean }[] } | null>(null);
  const [msg, setMsg] = useState<{ cls: string; text: string } | null>(null);
  useEffect(() => {
    api<typeof members>('GET', `/v1/orgs/${orgId}/members`).then((ms) => {
      setMembers(ms);
      const init: Record<string, SignerRole | ''> = {};
      for (const m of ms) for (const { publicKey: k } of m.keys) init[k] = m.role === 'owner' ? 'owner' : m.role === 'admin' ? 'admin' : m.role === 'approver' ? 'approver' : '';
      setChoice(init);
    });
  }, [orgId]);
  const selected = () =>
    members.flatMap((m) => m.keys.filter(({ publicKey: k }) => choice[k]).map(({ publicKey: k }) => ({ personId: m.personId, publicKey: k, role: choice[k] as SignerRole })));
  const preview = async () => {
    setMsg(null);
    try {
      setPlan(await api('POST', `/v1/orgs/${orgId}/vaults/plan`, { members: selected() }));
    } catch (x) {
      setPlan(null);
      setMsg({ cls: 'bad', text: (x as Error).message });
    }
  };
  const create = async () => {
    try {
      const r = await api<{ ticket: string }>('POST', `/v1/orgs/${orgId}/vaults/setup`, { purpose, members: selected() });
      window.open(`${SIGNER}/#setup=${encodeURIComponent(r.ticket)}`, '_blank', 'noopener');
      setMsg({ cls: 'info', text: 'The signing page opened in a new tab: finish creating the vault there, then refresh this page.' });
    } catch (x) {
      setMsg({ cls: 'bad', text: (x as Error).message });
    }
  };
  const withKeys = members.filter((m) => m.keys.length);
  return (
    <div class="panel">
      <h2>Create a new vault</h2>
      <p class="muted">Choose whose keys sign for the new vault and in which role. We design the signing rules and check them against every safety rule before anything touches the network. On testnet the vault is funded with free test XLM.</p>
      {msg && <div class={`banner ${msg.cls}`}>{msg.text}</div>}
      {withKeys.length === 0 ? (
        <p class="muted">
          {CAN_REGISTER_HERE
            ? 'Nobody has registered a signing key yet. Owners, admins and approvers register one on the Team page: Register a signing key.'
            : 'Nobody has registered a signing key yet. Each approver registers one on the signing page first.'}
        </p>
      ) : (
        <>
        {!IN_DEMO && <p class="muted">Before you create the vault, phone each signer and compare the key code they read out with the one shown here. Ask them too what kind of key it is (an in-app key in their browser, Freighter or another wallet, or a hardware device): it must match the type shown. Take extra care with keys marked new (added in the last 24 hours). The software does not check that these calls happened.</p>}
        <table>
          <thead><tr><th>Person</th><th>Key</th><th>Role in this vault</th></tr></thead>
          <tbody>
            {withKeys.flatMap((m) =>
              m.keys.map((key) => (
                <tr key={key.publicKey}>
                  <td>{m.displayName}{m.email && <><br /><span class="muted">{m.email}</span></>}</td>
                  <td><span class="mono">{key.code}</span><br /><KeyType k={key} /> <NewFlag k={key} /></td>
                  <td>
                    <select value={choice[key.publicKey] ?? ''} onChange={(e) => { setChoice({ ...choice, [key.publicKey]: (e.target as HTMLSelectElement).value as SignerRole | '' }); setPlan(null); }} style="width:auto">
                      <option value="">Not a signer</option><option value="approver">Approver</option><option value="admin">Admin</option><option value="owner">Owner</option><option value="cold_backup">Cold backup (hardware)</option>
                    </select>
                  </td>
                </tr>
              )),
            )}
          </tbody>
        </table>
        </>
      )}
      <label for="cvp">Purpose</label>
      <select id="cvp" value={purpose} onChange={(e) => setPurpose((e.target as HTMLSelectElement).value)}>
        <option value="operating">Operating</option><option value="reserve">Reserve</option><option value="ramp_gateway">Ramp gateway</option>
      </select>
      <div class="row" style="margin-top:12px"><button onClick={preview} disabled={!withKeys.length}>Preview signing rules</button></div>
      {plan && (
        <div style="margin-top:12px">
          <div class="banner ok">These rules pass every safety check.</div>
          {plan.signers.filter((x) => x.declared && x.role === 'cold_backup').map((x) => (
            <div class="warn danger" key={x.key}>Rule C5 (hardware cold backup) passes only because {x.displayName ?? short(x.key)} declared their key as hardware. Nobody has verified that.</div>
          ))}
          <ul>{plan.summary.map((s) => <li key={s}>{s}</li>)}</ul>
          <p class="muted">Weights: {plan.signers.map((s) => `${s.displayName ?? short(s.key)} ${s.role.replace('_', ' ')} ${s.weight}`).join(' · ')}. Thresholds: low {plan.thresholds.low}, medium {plan.thresholds.medium}, high {plan.thresholds.high}.</p>
          <div class="row"><button class="primary" onClick={create}>Create vault on the signing page</button></div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
function Audit({ orgId }: { orgId: string }) {
  const [data, setData] = useState<{ records: { seq: number; eventType: string; actor: string; subjectRef: string; at: string; hash: string }[]; verification: { ok: boolean; count?: number; head?: string; brokenAt?: number; reason?: string } } | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    api<typeof data & object>('GET', `/v1/orgs/${orgId}/audit`).then(setData, (e) => setErr((e as Error).message));
  }, [orgId]);
  if (err) return <div class="banner bad">{err}</div>;
  if (!data) return <p class="muted">Loading…</p>;
  const v = data.verification;
  return (
    <>
      <h1>Audit log</h1>
      <div class={`banner ${v.ok ? 'ok' : 'bad'}`}>{v.ok ? `Hash chain verified: ${v.count} records, head ${short(v.head ?? '')}.` : `Chain broken at record ${v.brokenAt}: ${v.reason}`}</div>
      <div class="panel">
        <table>
          <thead><tr><th>#</th><th>Event</th><th class="hide-sm">Actor</th><th class="hide-sm">Subject</th><th>When</th></tr></thead>
          <tbody>{[...data.records].reverse().map((r) => <tr key={r.seq}><td>{r.seq}</td><td>{r.eventType}</td><td class="mono hide-sm">{short(r.actor)}</td><td class="mono hide-sm">{short(r.subjectRef)}</td><td class="muted">{when(r.at)}</td></tr>)}</tbody>
        </table>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------------------------
/**
 * "Your signing keys" (ADR 023): the signed-in person's keys, and the button that asks the API for a
 * one-time registration link and opens the signing page with it. The API wants a sign-in from the
 * last 15 minutes; when it is older, this sends a fresh sign-in link by email instead.
 */
function MyKeys({ orgId, me, keys, reload }: { orgId: string; me: Me; keys: KeyInfo[] | null; reload: () => void }) {
  const [msg, setMsg] = useState<{ cls: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const register = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api<{ ticket: string; expiresAt: string }>('POST', `/v1/orgs/${orgId}/key-registration/ticket`);
      window.open(`${SIGNER}/#register=${encodeURIComponent(r.ticket)}`, '_blank', 'noopener');
      setMsg({ cls: 'info', text: 'The signing page opened in a new tab. Register your key there (the link works once, for 15 minutes), then come back here and press Refresh.' });
    } catch (x) {
      const code = x instanceof ApiError ? x.code : '';
      if (code === 'STEP_UP_REQUIRED') {
        if (me.email) await api('POST', '/v1/auth/magic-link', { email: me.email }).catch(() => undefined);
        setMsg({
          cls: 'info',
          text: me.email
            ? 'For your security, adding a key needs a fresh sign-in. We emailed you a new sign-in link: open it, then come back here and press the button again.'
            : 'For your security, adding a key needs a fresh sign-in. Sign out, sign in again, then press the button again.',
        });
      } else if (code === 'KEY_LIMIT') setMsg({ cls: 'bad', text: 'You already have 5 signing keys, the most a person can register.' });
      else if (code === 'RATE_LIMITED') setMsg({ cls: 'bad', text: 'You asked for 5 registration links in the last hour, the most allowed. Try again in an hour.' });
      else setMsg({ cls: 'bad', text: (x as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="panel">
      <div class="row" style="justify-content:space-between"><h2 style="margin:0">Your signing keys</h2><button onClick={reload}>Refresh</button></div>
      {msg && <div class={`banner ${msg.cls}`} style="margin:12px 0 0">{msg.text}</div>}
      {keys === null ? (
        <p class="muted">Loading…</p>
      ) : keys.length === 0 ? (
        <p class="muted">You have no signing key yet.</p>
      ) : (
        <table style="margin-top:8px">
          <thead><tr><th>Key code</th><th>Type</th><th>Registered</th></tr></thead>
          <tbody>{keys.map((k) => <tr key={k.publicKey}><td class="mono">{k.code}</td><td><KeyType k={k} /></td><td class="muted">{when(k.createdAt)} <NewFlag k={k} /></td></tr>)}</tbody>
        </table>
      )}
      {CAN_REGISTER_HERE && (
        <>
          <div class="row" style="margin-top:12px"><button class="primary" disabled={busy} onClick={register}>Register a signing key</button></div>
          <p class="muted">
            Opens the signing page in a new tab with a one-time link that lasts 15 minutes.{' '}
            {me.keyAlertsEmailed
              ? "An email alert about every new key goes to you and to your organisations' owners and admins."
              : "This server does not send email alerts yet: tell your organisations' owners and admins when you register a key."}{' '}
            Before putting a key in a vault, an admin should phone you: read out its key code and say what kind of key it is (an in-app key in your browser, Freighter or another wallet, or a hardware device). The software does not check that this call happened yet.
          </p>
        </>
      )}
    </div>
  );
}

function Team({ orgId, role, me }: { orgId: string; role: Role; me: Me }) {
  const [members, setMembers] = useState<Member[] | null>(null);
  const [f, setF] = useState({ email: '', displayName: '', role: 'approver' as Role });
  const [msg, setMsg] = useState<{ cls: string; text: string } | null>(null);
  const load = () => api<Member[]>('GET', `/v1/orgs/${orgId}/members`).then(setMembers, (e) => setMsg({ cls: 'bad', text: (e as Error).message }));
  useEffect(() => void load(), [orgId]);
  // Coming back from the signing page's tab shows the new key without a manual refresh.
  useEffect(() => {
    const back = () => document.visibilityState === 'visible' && void load();
    addEventListener('visibilitychange', back);
    return () => removeEventListener('visibilitychange', back);
  }, [orgId]);
  const canInvite = role === 'owner' || role === 'admin';
  const mine = members ? (members.find((m) => m.personId === me.personId)?.keys ?? []) : null;
  return (
    <>
      <h1>Team</h1>
      {msg && <div class={`banner ${msg.cls}`}>{msg.text}</div>}
      {SIGNING_ROLES.includes(role) && <MyKeys orgId={orgId} me={me} keys={mine} reload={() => void load()} />}
      <div class="panel">
        <table>
          <thead><tr><th>Name</th><th class="hide-sm">Email</th><th>Role</th><th>Signing keys</th></tr></thead>
          <tbody>
            {(members ?? []).map((m) => (
              <tr key={m.personId}>
                <td>{m.displayName}</td>
                <td class="hide-sm">{m.email}</td>
                <td><span class="pill">{m.role}</span></td>
                <td>{m.keys.length ? m.keys.map((k) => <div key={k.publicKey}><span class="mono">{k.code}</span> · <KeyType k={k} /> <NewFlag k={k} /></div>) : <span class="muted">none yet</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {canInvite && (
        <form
          class="panel"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              await api('POST', `/v1/orgs/${orgId}/members`, f);
              setMsg({ cls: 'ok', text: `Added ${f.email}. They can sign in with their email; there is no password.` });
              setF({ email: '', displayName: '', role: 'approver' });
              void load();
            } catch (x) {
              // Adding an owner, admin or approver (people who can hold a vault key) needs a fresh sign-in.
              if (x instanceof ApiError && x.code === 'STEP_UP_REQUIRED') {
                if (me.email) await api('POST', '/v1/auth/magic-link', { email: me.email }).catch(() => undefined);
                setMsg({
                  cls: 'info',
                  text: me.email
                    ? 'For your security, adding someone who can approve payments needs a fresh sign-in. We emailed you a new sign-in link: open it, then add the teammate again.'
                    : 'For your security, adding someone who can approve payments needs a fresh sign-in. Sign out, sign in again, then add the teammate again.',
                });
              } else setMsg({ cls: 'bad', text: (x as Error).message });
            }
          }}
        >
          <h2>Add a teammate</h2>
          <label for="te">Work email</label>
          <input id="te" type="email" required value={f.email} onInput={(e) => setF({ ...f, email: (e.target as HTMLInputElement).value })} />
          <label for="tn">Name</label>
          <input id="tn" required value={f.displayName} onInput={(e) => setF({ ...f, displayName: (e.target as HTMLInputElement).value })} />
          <label for="tr">Role</label>
          <select id="tr" value={f.role} onChange={(e) => setF({ ...f, role: (e.target as HTMLSelectElement).value as Role })}>
            <option value="approver">Approver: signs payments</option>
            <option value="preparer">Preparer: drafts payments, cannot approve</option>
            <option value="viewer">Viewer / auditor: read-only, sees the audit log</option>
            <option value="admin">Admin: team and vault setup</option>
            {role === 'owner' && <option value="owner">Owner</option>}
          </select>
          <p class="muted">Roles control what people can do in the console. Who can actually move money is set by the vault's signers on the network.</p>
          <div class="row"><button class="primary">Add teammate</button></div>
        </form>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------------------------
function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [loginErr, setLoginErr] = useState<string | null>(null);
  const [orgId, setOrgId] = useState<string>('');
  const route = useHashRoute();

  useEffect(() => {
    void (async () => {
      setLoginErr(await completeLoginFromLink());
      try {
        const m = await api<Me>('GET', '/v1/me');
        setMe(m);
        setOrgId(m.orgs[0]?.orgId ?? '');
      } catch {
        setMe(null);
      }
    })();
  }, []);

  if (me === undefined) return <p class="center muted">Loading…</p>;
  if (me === null)
    return (
      <>
        {loginErr && <div class="center banner bad">{loginErr}</div>}
        <Login />
      </>
    );
  const org = me.orgs.find((o) => o.orgId === orgId);
  if (!org) return <div class="center panel">You are not a member of any organisation yet. Ask an admin to invite you.</div>;

  const [, page, id] = route.split('/') as [string, string?, string?];
  const nav = [
    ['', 'Inbox'],
    ['new', 'New payment'],
    ['vaults', 'Vaults'],
    ['team', 'Team'],
    ['audit', 'Audit'],
  ] as const;
  const canPropose = ['owner', 'admin', 'preparer', 'approver'].includes(org.role);
  return (
    <>
      <header>
        <span class="brand">Treasury Console</span>
        <nav>{nav.filter(([k]) => k !== 'new' || canPropose).map(([k, label]) => <a key={k} href={`#/${k}`} class={(page ?? '') === k ? 'active' : ''}>{label}</a>)}</nav>
        <span class="who">
          {me.orgs.length > 1 ? (
            <select value={orgId} onChange={(e) => setOrgId((e.target as HTMLSelectElement).value)} style="width:auto">
              {me.orgs.map((o) => <option value={o.orgId} key={o.orgId}>{o.name}</option>)}
            </select>
          ) : (
            <span>{org.name}</span>
          )}
          <span class="pill">{org.network}</span>
          <span>{me.displayName} · {org.role}</span>
          <button onClick={async () => { await api('POST', '/v1/auth/logout').catch(() => undefined); location.reload(); }}>Sign out</button>
        </span>
      </header>
      <main>
        {org.network !== 'mainnet' && <div class="banner info">Test network: no real money moves here.</div>}
        {page === 'p' && id ? <ProposalDetail orgId={orgId} id={id} role={org.role} /> : page === 'new' ? <NewPayment orgId={orgId} /> : page === 'vaults' ? <Vaults orgId={orgId} role={org.role} /> : page === 'team' ? <Team orgId={orgId} role={org.role} me={me} /> : page === 'audit' ? <Audit orgId={orgId} /> : <Inbox orgId={orgId} />}
      </main>
    </>
  );
}

render(<App />, document.getElementById('app')!);
