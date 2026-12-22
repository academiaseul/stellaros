/**
 * TypeScript client for the StellarOS developer API.
 *
 *   const stellaros = new StellarOS({ baseUrl, apiKey: process.env.STELLAROS_API_KEY!, orgId });
 *   const p = await stellaros.payments.propose({ walletId, destination, asset: { code: 'XLM' }, amount: '12.5', idempotencyKey: 'invoice-1042' });
 *   console.log(p.explanation.operations.map((op) => op.summary));
 *   const done = await stellaros.payments.waitUntilFinal(p.proposalId);
 *
 * What it can do is what an API key can do: propose payments and read. It cannot approve, sign or
 * submit: approvers sign on their own devices, and no key that can move funds ever passes through
 * this code. For servers (Node 22 or later): an API key does not belong in a browser.
 *
 * No dependencies. Reference for every route and error code: docs/API.md.
 */
import { randomUUID } from 'node:crypto';
import { verifyAuditChain } from './audit.js';
import { StellarOSApiError, StellarOSConnectionError, StellarOSError, StellarOSWaitTimeoutError } from './errors.js';
import { SETTLED_STATES, type AuditRecord, type AuditTrail, type ChainCheck, type Proposal, type ProposalSummary, type ProposedPayment, type ProposeInput, type Vault } from './types.js';

export * from './types.js';
export * from './errors.js';
export { verifyAuditChain, canonicalJson } from './audit.js';
export { verifyWebhook, type VerifyWebhookInput } from './webhooks.js';

/** A new idempotency key, for when your system has no id of its own for the payment. Store it before you send. */
export const newIdempotencyKey = (): string => randomUUID();

export interface StellarOSOptions {
  /** Where the API is, e.g. `https://treasury.example.com`. https only (http is accepted for localhost and 127.0.0.1). */
  baseUrl: string;
  /** An API key: `sos_test_…`. Read it from your secret store or environment; never put it in code. */
  apiKey: string;
  /** Your organisation's id. */
  orgId: string;
  /** Time limit for one request, in milliseconds. Default 30 000. */
  timeoutMs?: number;
  /** How many times a request is sent again after no answer, a 429 or a 502/503/504. Default 2. */
  maxRetries?: number;
  /** A replacement for the global `fetch` (tests, proxies). */
  fetch?: typeof fetch;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const AMOUNT = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/;
const RETRY_STATUS = new Set([429, 502, 503, 504]);
/** The longest a timer can run. */
const MAX_TIMER = 2_147_483_647;
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((ok, no) => {
    if (signal?.aborted) return no(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      ok();
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      no(signal!.reason);
    };
    signal?.addEventListener('abort', stop, { once: true });
  });

export interface WaitOptions {
  /** Give up after this long, in milliseconds. Default 10 minutes. Giving up cancels nothing. */
  timeoutMs?: number;
  /** Time between two reads, in milliseconds. Default 3000, at least 500. */
  intervalMs?: number;
  /** Stops the wait. */
  signal?: AbortSignal;
  /** Called with the proposal each time its state or its round's state changes (and once at the start). */
  onChange?: (proposal: Proposal) => void;
}

export class StellarOS {
  readonly #apiKey: string;
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  /** The organisation every call is made for. */
  readonly orgId: string;

  constructor(opts: StellarOSOptions) {
    if (!opts || typeof opts !== 'object') throw new StellarOSError('options are required: { baseUrl, apiKey, orgId }');
    let url: URL;
    try {
      url = new URL(opts.baseUrl);
    } catch {
      throw new StellarOSError('baseUrl is not a valid address');
    }
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new StellarOSError('baseUrl must start with https:// (an API key is never sent over plain http)');
    if (url.username || url.password || url.search || url.hash) throw new StellarOSError('baseUrl must be only the address of the API, without credentials, query or fragment');
    // Never echo what was passed as the key: it may be a real one in the wrong place.
    if (typeof opts.apiKey !== 'string' || !/^sos_[a-z]+_[0-9a-f]{8}_[A-Za-z0-9_-]{20,}$/.test(opts.apiKey)) throw new StellarOSError('apiKey does not look like an API key (sos_test_…)');
    if (typeof opts.orgId !== 'string' || !UUID.test(opts.orgId)) throw new StellarOSError('orgId must be the organisation id (a lowercase UUID)');
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const maxRetries = opts.maxRetries ?? 2;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMER) throw new StellarOSError('timeoutMs must be a whole number of milliseconds, from 1 to 2147483647');
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10) throw new StellarOSError('maxRetries must be a whole number from 0 to 10');
    const f = opts.fetch ?? globalThis.fetch;
    if (typeof f !== 'function') throw new StellarOSError('no fetch available: use Node 22 or later, or pass one in options');
    this.#base = `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
    this.#apiKey = opts.apiKey;
    this.#fetch = f;
    this.#timeoutMs = timeoutMs;
    this.#maxRetries = maxRetries;
    this.orgId = opts.orgId;
  }

  /** So that logging or printing the client never shows the key. */
  toJSON() {
    return { baseUrl: this.#base, orgId: this.orgId, apiKey: `${/^sos_[a-z]+_[0-9a-f]{8}/.exec(this.#apiKey)![0]}…` };
  }
  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `StellarOS ${JSON.stringify(this.toJSON())}`;
  }

  /**
   * One request. Sent again (up to maxRetries times) only when that cannot repeat an effect: every
   * read, and a proposal, which the server recognises by its idempotency key.
   */
  async #request<T>(method: 'GET' | 'POST', path: string, init: { body?: unknown; headers?: Record<string, string>; signal?: AbortSignal; auth?: boolean } = {}): Promise<T> {
    let last: StellarOSError | undefined;
    let retryAfter: string | null = null;
    for (let attempt = 0; attempt <= this.#maxRetries; attempt++) {
      if (attempt > 0) await sleep(retryDelay(attempt, retryAfter), init.signal);
      retryAfter = null;
      if (init.signal?.aborted) throw init.signal.reason;
      const limit = AbortSignal.timeout(this.#timeoutMs);
      const signal = init.signal ? AbortSignal.any([init.signal, limit]) : limit;
      let res: Response;
      let text: string;
      try {
        res = await this.#fetch(`${this.#base}${path}`, {
          method,
          // A redirect is never followed: the key must not travel on to another host.
          redirect: 'manual',
          signal,
          headers: {
            accept: 'application/json',
            'user-agent': 'stellaros-sdk-ts/0.1.0',
            ...(init.auth === false ? {} : { authorization: `Bearer ${this.#apiKey}` }),
            ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
            ...init.headers,
          },
          ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        });
        // The answer's body is read under the same time limit as the rest.
        text = await res.text();
      } catch (e) {
        if (init.signal?.aborted) throw init.signal.reason;
        const timeout = limit.aborted;
        // Only a short description: nothing is gained by passing a lower-level message on.
        last = new StellarOSConnectionError(timeout ? `no answer within ${this.#timeoutMs} ms` : `could not reach the API (${describe(e)})`, timeout);
        continue;
      }
      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) throw new StellarOSApiError(res.status, 'UNEXPECTED_RESPONSE', 'the address answers with a redirect, which is not followed: is baseUrl the API\'s exact address?');
      let json: unknown;
      try {
        json = text ? JSON.parse(text) : undefined;
      } catch {
        json = undefined;
      }
      // An answer of the API is always an object or a list.
      if (res.ok && typeof json === 'object' && json !== null) return json as T;
      const err = (json as { error?: { code?: unknown; message?: unknown } } | null | undefined)?.error;
      const apiError =
        !res.ok && err && typeof err.code === 'string'
          ? new StellarOSApiError(res.status, this.#clean(err.code, 80), this.#clean(typeof err.message === 'string' ? err.message : err.code, 500))
          : new StellarOSApiError(res.status, 'UNEXPECTED_RESPONSE', `the answer (HTTP ${res.status}) was not the API's JSON: is baseUrl the API's address?`);
      if (!RETRY_STATUS.has(res.status)) throw apiError;
      last = apiError;
      retryAfter = res.headers.get('retry-after');
    }
    throw last!;
  }

  /** Text from the other side, before it goes into an error: never the key (should anything echo it back), and not endless. */
  #clean(text: string, max: number): string {
    return text.split(this.#apiKey).join('[api key]').slice(0, max);
  }

  #id(value: string, what: string): string {
    if (typeof value !== 'string' || !UUID.test(value)) throw new StellarOSError(`${what} must be an id (a lowercase UUID)`);
    return value;
  }

  readonly payments = {
    /**
     * Propose a payment from a vault. Nothing moves yet: the answer says exactly what the
     * transaction would do, and approvers then sign on their own devices.
     */
    propose: async (input: ProposeInput, opts: { signal?: AbortSignal } = {}): Promise<ProposedPayment> => {
      if (!input || typeof input !== 'object') throw new StellarOSError('propose needs { walletId, destination, asset, amount, idempotencyKey }');
      if (typeof input.amount !== 'string') throw new StellarOSError('amount must be a decimal string such as "12.5", never a number: floats cannot hold money exactly');
      if (!AMOUNT.test(input.amount)) throw new StellarOSError('amount must be a plain decimal such as "12.5": digits, at most one point, no sign, spaces or exponent');
      const idem = input.idempotencyKey;
      if (typeof idem !== 'string' || idem.length < 8 || idem.length > 128 || !/^[\x21-\x7e]+$/.test(idem)) throw new StellarOSError('idempotencyKey must be 8 to 128 printable characters without spaces, naming this payment in your system');
      this.#id(input.walletId, 'walletId');
      if (typeof input.destination !== 'string' || !input.destination) throw new StellarOSError('destination is required');
      if (!input.asset || typeof input.asset.code !== 'string') throw new StellarOSError('asset is required: { code: "XLM" } or { code, issuer }');
      const issuer = (input.asset as { issuer?: string }).issuer;
      // Named fields only: nothing else in `input` is sent.
      const body = {
        walletId: input.walletId,
        destination: input.destination,
        asset: issuer !== undefined ? { code: input.asset.code, issuer } : { code: input.asset.code },
        amount: input.amount,
        ...(input.memo !== undefined ? { memo: input.memo } : {}),
      };
      return this.#request('POST', `/v1/orgs/${this.orgId}/proposals`, { body, headers: { 'idempotency-key': idem }, ...opts });
    },

    /** One proposal with its explanation and where it stands. */
    get: async (proposalId: string, opts: { signal?: AbortSignal } = {}): Promise<Proposal> => {
      const p = await this.#request<Proposal>('GET', `/v1/orgs/${this.orgId}/proposals/${this.#id(proposalId, 'proposalId')}`, opts);
      if (typeof p?.state !== 'string') throw new StellarOSApiError(200, 'UNEXPECTED_RESPONSE', "the answer was not a proposal: is baseUrl the API's address?");
      return p;
    },

    /** The latest proposals (the server returns at most 50), newest first. */
    list: (opts: { signal?: AbortSignal } = {}): Promise<ProposalSummary[]> => this.#request('GET', `/v1/orgs/${this.orgId}/proposals`, opts),

    /**
     * Read a proposal again and again until nothing more can happen to it, and return it. Check
     * `state`: only CONFIRMED means the payment went through. The others are FAILED_ONCHAIN,
     * BLOCKED, REJECTED, EXPIRED, CANCELLED and STALE (its transaction can no longer run; nothing
     * was paid).
     *
     * A read that fails for a passing reason (no answer, a 429, a 502/503/504) does not end the
     * wait: the next read comes one interval later. Any other error does.
     *
     * Throws `StellarOSWaitTimeoutError` when the time is up. That cancels nothing: people may
     * still be signing. With signed webhooks you do not need to wait like this at all.
     */
    waitUntilFinal: async (proposalId: string, opts: WaitOptions = {}): Promise<Proposal> => {
      const timeoutMs = opts.timeoutMs ?? 10 * 60_000;
      const interval = opts.intervalMs ?? 3000;
      if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new StellarOSError('timeoutMs must be a number of milliseconds, 0 or more');
      if (!Number.isFinite(interval) || interval < 0) throw new StellarOSError('intervalMs must be a number of milliseconds');
      const intervalMs = Math.min(Math.max(interval, 500), MAX_TIMER);
      this.#id(proposalId, 'proposalId');
      const started = performance.now();
      let seen = '';
      let lastState = 'unknown';
      for (;;) {
        let p: Proposal | undefined;
        try {
          p = await this.payments.get(proposalId, opts.signal ? { signal: opts.signal } : {});
        } catch (e) {
          const passing = e instanceof StellarOSConnectionError || (e instanceof StellarOSApiError && RETRY_STATUS.has(e.status));
          if (!passing) throw e;
        }
        if (p) {
          lastState = p.state;
          const now = `${p.state}/${p.roundState}`;
          if (now !== seen) {
            seen = now;
            opts.onChange?.(p);
          }
          if (SETTLED_STATES.includes(p.state)) return p;
        }
        if (performance.now() - started + intervalMs > timeoutMs) throw new StellarOSWaitTimeoutError(proposalId, lastState);
        await sleep(intervalMs, opts.signal);
      }
    },
  };

  readonly vaults = {
    /** The organisation's vaults (those the key is limited to, when it is limited), with their signers and safety findings. */
    list: (opts: { signal?: AbortSignal } = {}): Promise<Vault[]> => this.#request('GET', `/v1/orgs/${this.orgId}/wallets`, opts),
  };

  readonly audit = {
    /** The whole audit log, oldest first, with the server's own check of it. A key limited to some vaults cannot read it. */
    read: (opts: { signal?: AbortSignal } = {}): Promise<AuditTrail> => this.#request('GET', `/v1/orgs/${this.orgId}/audit`, opts),

    /**
     * Read the audit log and check its hash chain on this machine, instead of taking the server's
     * word. Pass what the previous call returned as `after` to also check that nothing seen
     * before was rewritten or dropped.
     */
    verify: async (opts: { after?: { count: number; head: string }; signal?: AbortSignal } = {}): Promise<{ check: ChainCheck; records: AuditRecord[] }> => {
      const trail = await this.audit.read(opts.signal ? { signal: opts.signal } : {});
      // No list of records is not an empty log: it is an answer that cannot be checked.
      if (!Array.isArray(trail?.records)) return { check: { ok: false, brokenAt: 0, reason: 'the answer holds no list of records' }, records: [] };
      const records = trail.records;
      const foreign = records.find((r) => r !== null && typeof r === 'object' && r.orgId !== this.orgId);
      if (foreign) return { check: { ok: false, brokenAt: foreign.seq, reason: 'record belongs to another organisation' }, records };
      return { check: verifyAuditChain(records, opts.after ? { after: opts.after } : {}), records };
    },
  };

  /** The OpenAPI 3.1 description of the server's own routes. No key is sent. */
  openapi(opts: { signal?: AbortSignal } = {}): Promise<Record<string, unknown>> {
    return this.#request('GET', '/v1/openapi.json', { ...opts, auth: false });
  }
}

/**
 * Wait before a retry: what the server asked for in Retry-After (seconds or a date; at most 30 s),
 * else 0.5 s, 1 s, 2 s … with jitter.
 */
function retryDelay(attempt: number, retryAfter: string | null): number {
  if (retryAfter !== null && retryAfter.trim() !== '') {
    const seconds = /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter) : (Date.parse(retryAfter) - Date.now()) / 1000;
    if (Number.isFinite(seconds)) return Math.min(Math.max(seconds, 0), 30) * 1000;
  }
  const base = Math.min(500 * 2 ** (attempt - 1), 8000);
  return base / 2 + Math.random() * (base / 2);
}

function describe(e: unknown): string {
  const code = (e as { cause?: { code?: unknown } })?.cause?.code ?? (e as { code?: unknown })?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'network error';
}
