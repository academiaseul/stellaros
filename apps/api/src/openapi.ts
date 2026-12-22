/**
 * The API reference, built from the server's own routes.
 *
 * Paths, methods and request checks (the JSON schemas Fastify enforces) are read from the routes as
 * they are registered, so the reference cannot list a route that does not exist or a body rule the
 * server does not apply. What code cannot say about itself (what a route is for, who may call it,
 * which errors it answers with) lives in `route-docs.ts`; tests fail when a route has no entry, an
 * entry has no route, or an error code in the source is missing from `ERRORS` below.
 *
 * Output: an OpenAPI 3.1 document (served at GET /v1/openapi.json, committed as docs/openapi.json)
 * and a Markdown page (docs/API.md). Both are deterministic: no dates, no host names.
 */
import type { FastifyInstance } from 'fastify';
import { STATES, TERMINAL } from '@stellaros/kernel';
import { ROUTE_DOCS, GROUPS, type AuthKind, type RouteDoc } from './route-docs.js';

/** Every error code the API answers with. One code, one HTTP status. */
export const ERRORS: Record<string, { status: number; meaning: string }> = {
  // 400: the request itself is wrong; sending it again unchanged will fail again.
  AMOUNT_FORMAT: { status: 400, meaning: 'The amount is not a plain decimal.' },
  AMOUNT_INVALID: { status: 400, meaning: 'The amount cannot be read.' },
  AMOUNT_NOT_POSITIVE: { status: 400, meaning: 'The amount must be greater than zero.' },
  AMOUNT_OVERFLOW: { status: 400, meaning: 'The amount is larger than the network can hold.' },
  AMOUNT_PRECISION: { status: 400, meaning: 'The amount has more than 7 decimal places.' },
  BAD_REQUEST: { status: 400, meaning: 'The request is malformed: the body is not valid JSON, or a field is missing, of the wrong type or outside its limits. The message names the field.' },
  BAD_EVENTS: { status: 400, meaning: 'A webhook’s `events` must be left out for every event, or list event types from the reference.' },
  BAD_NAME: { status: 400, meaning: 'An API key needs a name of 1 to 80 characters.' },
  BAD_PROOF: { status: 400, meaning: 'The signed proof of key ownership does not verify for this person and key.' },
  BAD_SCOPES: { status: 400, meaning: 'Scopes must be one or both of `propose` and `read`.' },
  BAD_URL: { status: 400, meaning: 'A webhook address must be a public `https://` host name: no IP address, no user name or password, no local or internal name.' },
  BAD_WALLETS: { status: 400, meaning: '`walletIds` must list at least one vault of this organisation, or be left out.' },
  DECLARED_HARDWARE_IN_APP: { status: 400, meaning: 'A key generated on the signing page can never be declared a hardware key.' },
  DECLARED_NOT_HARDWARE: { status: 400, meaning: 'Only a hardware key can be declared hardware.' },
  DUPLICATE_KEY: { status: 400, meaning: 'The same signing key is listed twice in a vault plan.' },
  IDEMPOTENCY_KEY_REQUIRED: { status: 400, meaning: 'Proposing a payment needs an `Idempotency-Key` header of 8 to 128 characters.' },
  INVALID_ADDRESS: { status: 400, meaning: 'The vault address is not a Stellar account address (G…).' },
  INVALID_ASSET: { status: 400, meaning: 'The asset must be XLM, or a code with its issuer.' },
  INVALID_DESTINATION: { status: 400, meaning: 'The destination must be a G… or M… address. Classic payments cannot go to contract addresses.' },
  INVALID_EMAIL: { status: 400, meaning: 'Not a valid email address.' },
  INVALID_KEY: { status: 400, meaning: 'Not a Stellar public key (G…).' },
  KEY_NOT_REGISTERED: { status: 400, meaning: 'A key in a vault plan is not a registered signing key of the member it is listed for.' },
  MEMO_TOO_LONG: { status: 400, meaning: 'A text memo is at most 28 bytes.' },
  NETWORK_UNSUPPORTED: { status: 400, meaning: 'Key registration is not available on this server’s network.' },
  NOT_TESTNET: { status: 400, meaning: 'Automatic funding of a new vault account exists on testnet only.' },
  PLAN_IMPOSSIBLE: { status: 400, meaning: 'No signer setup for these members can keep the vault safety rules. The message says why.' },
  PLAN_INVALID: { status: 400, meaning: 'The vault plan breaks a safety rule. The message says why.' },
  REASON_TOO_LONG: { status: 400, meaning: 'A reason is at most 500 characters.' },
  SECRET_KEY: { status: 400, meaning: 'A secret key (S…) was sent where a public key belongs. Treat that key as exposed.' },
  SELF_PAYMENT: { status: 400, meaning: 'The destination is the vault itself.' },
  SIGNATURE_INVALID: { status: 400, meaning: 'The vault setup transaction must carry exactly one valid signature, from the new account.' },
  SIGNATURE_REJECTED: { status: 400, meaning: 'The signature does not verify for this key over this transaction, or the key is not a signer that counts. The message says which.' },
  TOO_MANY_SIGNERS: { status: 400, meaning: 'A Stellar account can have at most 20 signers.' },
  TX_CHANGED: { status: 400, meaning: 'The signed setup transaction is not the one that was explained.' },
  XDR_INVALID: { status: 400, meaning: 'Not a transaction for this network.' },
  // 401: the server does not know who is calling.
  UNAUTHENTICATED: { status: 401, meaning: 'No valid credential: no session, an expired session, or an API key that is unknown or revoked.' },
  INVALID_LINK: { status: 401, meaning: 'The sign-in link is invalid, used or expired.' },
  TICKET_INVALID: { status: 401, meaning: 'The signing link is invalid, used or expired, or is for another payment.' },
  REGISTRATION_INVALID: { status: 401, meaning: 'The key registration link is invalid, used or expired.' },
  SETUP_INVALID: { status: 401, meaning: 'The vault setup link is invalid or expired.' },
  // 403: the caller is known and may not do this.
  API_KEY_SCOPE: { status: 403, meaning: 'An API key cannot do this: the route does not take keys, the key lacks the scope, is for another organisation or vault, or the person who created it is no longer an owner or admin.' },
  BAD_ORIGIN: { status: 403, meaning: 'A request made with the session cookie did not come from the console.' },
  DECLARED_HARDWARE_OFF: { status: 403, meaning: 'This server does not accept declared hardware keys.' },
  FORBIDDEN: { status: 403, meaning: 'The person’s role does not allow this.' },
  KEY_NOT_YOURS: { status: 403, meaning: 'The signing key is not registered to the person signing.' },
  NOT_A_MEMBER: { status: 403, meaning: 'The person is not a member of this organisation.' },
  STEP_UP_REQUIRED: { status: 403, meaning: 'This needs a sign-in less than 15 minutes old. Sign in again, then repeat the request.' },
  TICKET_SCOPE: { status: 403, meaning: 'A signing link only works on its own payment, and never where a console session is required.' },
  // 404
  ACCOUNT_NOT_FOUND: { status: 404, meaning: 'The account does not exist on this network.' },
  NOT_FOUND: { status: 404, meaning: 'No such route, or no such person, vault, proposal, signing round, API key or webhook address in this organisation.' },
  // 409: the request is fine, the state it meets is not. Often worth another try later.
  ACCOUNT_NOT_READY: { status: 409, meaning: 'The new vault account is not on the ledger yet. Try again in a few seconds.' },
  ALREADY_IMPORTED: { status: 409, meaning: 'This account is already a vault of this organisation.' },
  ALREADY_DONE: { status: 409, meaning: 'This vault is already set up.' },
  ALREADY_MEMBER: { status: 409, meaning: 'This person is already a member.' },
  IDEMPOTENCY_KEY_REUSED: { status: 409, meaning: 'This `Idempotency-Key` was already used for a different request. Nothing about that request is shown.' },
  KEY_LIMIT: { status: 409, meaning: 'A person can register at most 5 signing keys.' },
  KEY_TAKEN: { status: 409, meaning: 'This signing key is registered to someone else.' },
  LANE_FULL: { status: 409, meaning: 'Another payment is collecting signatures on this vault. Finish or cancel it first.' },
  NOT_BUILT: { status: 409, meaning: 'Build the vault setup transaction before submitting it.' },
  NOT_FRESH: { status: 409, meaning: 'The new vault account already has signers or a changed master key.' },
  NOT_FUNDED: { status: 409, meaning: 'Fund the new vault account first.' },
  ROUND_EXPIRED: { status: 409, meaning: 'The signing round has expired.' },
  ROUND_NOT_OPEN: { status: 409, meaning: 'The signing round is no longer collecting signatures.' },
  SETUP_CHANGED: { status: 409, meaning: 'The vault setup changed while its transaction was being built. Try again.' },
  SETUP_NOT_APPLIED: { status: 409, meaning: 'The account on the network is not set up as planned yet. Try again in a minute.' },
  SETUP_PENDING: { status: 409, meaning: 'The network has not confirmed the setup transaction yet. Try again in a minute.' },
  TOO_MANY_WEBHOOKS: { status: 409, meaning: 'An organisation can have 5 webhook addresses. Delete one first.' },
  TOO_MANY_API_KEYS: { status: 409, meaning: 'An organisation can have 10 active API keys. Revoke one first.' },
  VAULT_ACCOUNT_GONE: { status: 409, meaning: 'The vault’s account no longer exists on the network.' },
  WALLET_NOT_ACTIVE: { status: 409, meaning: 'The vault is read-only, or fails the safety rules now, so it takes no new payments. When a rule fails now, the message names it.' },
  // 413, 415, 429
  PAYLOAD_TOO_LARGE: { status: 413, meaning: 'The request body is larger than 256 KB.' },
  UNSUPPORTED_MEDIA_TYPE: { status: 415, meaning: 'Request bodies must be `application/json`.' },
  RATE_LIMITED: { status: 429, meaning: 'Too many requests: 120 a minute per API key, 5 key registration links an hour per person.' },
  // 5xx
  INTERNAL: { status: 500, meaning: 'The server failed. Nothing is said about why; the request may be sent again.' },
  LANE_MISSING: { status: 500, meaning: 'The vault has no sequence lane. This is a server fault.' },
  FUNDING_FAILED: { status: 502, meaning: 'The testnet faucet did not fund the new account.' },
  SETUP_FAILED: { status: 502, meaning: 'The vault setup transaction failed on the network. Start the setup again.' },
  SUBMIT_REJECTED: { status: 502, meaning: 'The network rejected the vault setup transaction.' },
};

export interface CollectedRoute {
  method: string;
  url: string;
  body?: unknown;
  params?: unknown;
  query?: unknown;
}

/** Record every route as it is registered. Call before the first route. */
export function collectRoutes(app: FastifyInstance): CollectedRoute[] {
  const routes: CollectedRoute[] = [];
  app.addHook('onRoute', (r) => {
    for (const method of Array.isArray(r.method) ? r.method : [r.method]) {
      if (method !== 'GET' && method !== 'POST') continue; // HEAD twins of GET routes, the CORS preflight
      if (!r.url.startsWith('/v1/') && r.url !== '/healthz') continue; // the console's own pages
      const schema = (r.schema ?? {}) as { body?: unknown; params?: unknown; querystring?: unknown };
      routes.push({ method, url: r.url, ...(schema.body ? { body: schema.body } : {}), ...(schema.params ? { params: schema.params } : {}), ...(schema.querystring ? { query: schema.querystring } : {}) });
    }
  });
  return routes;
}

export const routeKey = (r: { method: string; url: string }) => `${r.method} ${r.url}`;

const AUTH: Record<AuthKind, { text: string; security: Record<string, never[]>[] }> = {
  public: { text: 'Anyone: no credential needed.', security: [] },
  session: { text: 'Console session (the `sos_session` cookie). Writes must come from the console’s origin.', security: [{ session: [] }] },
  'fresh-session': { text: 'Console session (the `sos_session` cookie) from a sign-in less than 15 minutes old, sent from the console’s origin. No Bearer token of any kind.', security: [{ session: [] }] },
  'session-only': { text: 'Console session (the `sos_session` cookie). Writes must come from the console’s origin. No Bearer token of any kind.', security: [{ session: [] }] },
  'session-or-key': { text: 'Console session, or an API key with the scope named below.', security: [{ session: [] }, { apiKey: [] }] },
  'session-or-ticket': { text: 'Console session, or the signing link for this round (`Authorization: Bearer <link>`).', security: [{ session: [] }, { signingLink: [] }] },
  'registration-link': { text: 'A key registration link (`Authorization: Bearer <link>`): one use, 15 minutes.', security: [{ registrationLink: [] }] },
  'setup-link': { text: 'A vault setup link (`Authorization: Bearer <link>`).', security: [{ setupLink: [] }] },
};

const authText = (d: RouteDoc) => (d.auth === 'session-or-key' ? `Console session, or an API key with scope \`${d.scope}\`.` : AUTH[d.auth].text);

/** Documented routes of this server, in reference order. Development-only routes are left out. */
function documented(routes: CollectedRoute[]): { route: CollectedRoute; doc: RouteDoc }[] {
  const byKey = new Map(routes.map((r) => [routeKey(r), r]));
  const out: { route: CollectedRoute; doc: RouteDoc }[] = [];
  for (const [key, doc] of Object.entries(ROUTE_DOCS)) {
    const route = byKey.get(key);
    if (route && !doc.dev) out.push({ route, doc });
  }
  return out.sort((a, b) => GROUPS.findIndex((g) => g.id === a.doc.group) - GROUPS.findIndex((g) => g.id === b.doc.group));
}

const pathParams = (url: string) => [...url.matchAll(/:([A-Za-z]+)/g)].map((m) => m[1]!);
const openApiPath = (url: string) => url.replace(/:([A-Za-z]+)/g, '{$1}');
const operationId = (r: CollectedRoute) =>
  `${r.method.toLowerCase()}${r.url
    .replace(/^\/v1/, '')
    .split(/[/:-]+/)
    .filter(Boolean)
    .map((p) => p[0]!.toUpperCase() + p.slice(1))
    .join('')}`;

const INTRO = [
  'The HTTP API of StellarOS, the open-source control plane behind Treasury Console: propose a payment, have people approve it on their own devices, and read what happened.',
  '',
  'Testnet only. The server holds no key that can move funds: nothing here signs a payment, and an API key can never sign, approve or change who signs.',
  '',
  'Errors always have the shape `{ "error": { "code": "…", "message": "…" } }`. Match on `code`; `message` is for people and may change.',
  '',
  'Independent project: not affiliated with, sponsored or endorsed by the Stellar Development Foundation.',
].join('\n');

/** The query parameters a route declares, read from its own schema (the one the server checks requests against). */
function queryParams(route: CollectedRoute): { name: string; required: boolean; description?: string; schema: Record<string, unknown> }[] {
  const q = route.query as { properties?: Record<string, Record<string, unknown>>; required?: string[] } | undefined;
  return Object.entries(q?.properties ?? {}).map(([name, full]) => {
    const { description, ...schema } = full;
    return { name, required: (q?.required ?? []).includes(name), ...(typeof description === 'string' ? { description } : {}), schema };
  });
}
function limitsOf(schema: Record<string, unknown>): string {
  if (schema.type === 'integer') return `a whole number${schema.minimum !== undefined ? ` from ${String(schema.minimum)}` : ''}${schema.maximum !== undefined ? ` to ${String(schema.maximum)}` : ''}`;
  if (schema.format === 'uuid' || typeof schema.pattern === 'string') return 'an id';
  return String(schema.type ?? 'text');
}

export function buildOpenApi(routes: CollectedRoute[]) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const { route, doc } of documented(routes)) {
    const paramSchema = ((route.params as { properties?: Record<string, unknown> } | undefined)?.properties ?? {}) as Record<string, unknown>;
    const parameters: unknown[] = pathParams(route.url).map((name) => ({ name, in: 'path', required: true, schema: paramSchema[name] ?? { type: 'string' } }));
    for (const h of doc.headers ?? []) parameters.push({ name: h.name, in: 'header', required: h.required, description: h.description, schema: { type: 'string' } });
    for (const q of queryParams(route)) parameters.push({ name: q.name, in: 'query', required: q.required, ...(q.description ? { description: q.description } : {}), schema: q.schema });

    const responses: Record<string, unknown> = {};
    for (const s of doc.success.status) responses[String(s)] = { description: doc.success.description, ...(doc.success.fields ? { 'x-fields': doc.success.fields } : {}) };
    const byStatus = new Map<number, string[]>();
    for (const code of [...doc.errors].sort()) {
      const e = ERRORS[code];
      if (!e) throw new Error(`${routeKey(route)} documents the unknown error code ${code}`);
      byStatus.set(e.status, [...(byStatus.get(e.status) ?? []), code]);
    }
    for (const [status, codes] of [...byStatus].sort((a, b) => a[0] - b[0]))
      responses[String(status)] = {
        description: codes.map((c) => `\`${c}\`: ${ERRORS[c]!.meaning}`).join('\n\n'),
        'x-error-codes': codes,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      };

    (paths[openApiPath(route.url)] ??= {})[route.method.toLowerCase()] = {
      operationId: operationId(route),
      tags: [GROUPS.find((g) => g.id === doc.group)!.title],
      summary: doc.summary,
      description: [doc.description, `**Who can call it:** ${authText(doc)}${doc.roles ? ` ${doc.roles}` : ''}`].filter(Boolean).join('\n\n'),
      security: AUTH[doc.auth].security,
      ...(doc.auth === 'session-or-key' ? { 'x-api-key-scope': doc.scope } : {}),
      ...(parameters.length ? { parameters } : {}),
      ...(route.body ? { requestBody: { required: true, content: { 'application/json': { schema: route.body } } } } : {}),
      responses,
    };
  }
  return {
    openapi: '3.1.0',
    info: { title: 'StellarOS API', version: 'v1', description: INTRO, license: { name: 'Apache-2.0', identifier: 'Apache-2.0' } },
    tags: GROUPS.map((g) => ({ name: g.title, description: g.description })),
    paths,
    components: {
      securitySchemes: {
        apiKey: { type: 'http', scheme: 'bearer', description: 'An API key (`sos_test_…`), created in the console by an owner or admin. It can propose payments and read; it can never sign.' },
        session: { type: 'apiKey', in: 'cookie', name: 'sos_session', description: 'The console’s session, set by signing in with an emailed link. HttpOnly and SameSite=Strict: for the console, not for programs.' },
        signingLink: { type: 'http', scheme: 'bearer', description: 'A 15-minute link for one signing round, handed by the console to the signing page. One write.' },
        registrationLink: { type: 'http', scheme: 'bearer', description: 'A one-time, 15-minute link to register a signing key, handed by the console to the signing page.' },
        setupLink: { type: 'http', scheme: 'bearer', description: 'A link for one vault setup, handed by the console to the signing page.' },
      },
      schemas: {
        Error: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message'],
              properties: { code: { type: 'string', enum: Object.keys(ERRORS).sort() }, message: { type: 'string', description: 'For people. May change; match on `code`.' } },
            },
          },
        },
      },
    },
    'x-errors': Object.fromEntries(Object.keys(ERRORS).sort().map((c) => [c, ERRORS[c]!])),
  };
}

// ---------------------------------------------------------------------------------------------
// Markdown

interface JsonSchema {
  type?: string;
  description?: string;
  enum?: string[];
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  required?: string[];
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
}

const PATTERNS: Record<string, string> = {
  '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$': 'id (lowercase UUID)',
  '^G[A-Z2-7]{55}$': 'Stellar public key (G…)',
  '^(0|[1-9][0-9]*)(\\.[0-9]+)?$': 'decimal string, such as `"12.5"` (never a JSON number)',
};

/** Steps the propose call runs through in one go; a stored proposal is never in one of them. */
const INSIDE_PROPOSE: ReadonlySet<string> = new Set(['DRAFT', 'VALIDATING', 'RISK_CHECK', 'HELD', 'BUILT', 'AWAITING_REVIEW']);

function describeType(s: JsonSchema): string {
  if (s.enum) return `one of ${s.enum.map((v) => `\`${v}\``).join(', ')}`;
  if (s.pattern) return PATTERNS[s.pattern] ?? `string matching \`${s.pattern}\``;
  if (s.type === 'array') {
    const n = s.minItems !== undefined || s.maxItems !== undefined ? ` (${s.minItems ?? 0} to ${s.maxItems ?? 'any number of'} items)` : '';
    return `list of ${s.items ? describeType(s.items) : 'values'}${n}`;
  }
  if (s.type === 'string') {
    if (s.minLength !== undefined && s.maxLength !== undefined) return `string, ${s.minLength} to ${s.maxLength} characters`;
    if (s.maxLength !== undefined) return `string, at most ${s.maxLength} characters`;
    if (s.minLength !== undefined) return `string, at least ${s.minLength} characters`;
    return 'string';
  }
  return s.type ?? 'value';
}

function bodyRows(s: JsonSchema, prefix = ''): string[] {
  const rows: string[] = [];
  for (const [name, prop] of Object.entries(s.properties ?? {})) {
    const path = `${prefix}${name}`;
    rows.push(`| \`${path}\` | ${(s.required ?? []).includes(name) ? 'yes' : 'no'} | ${describeType(prop)}${prop.description ? `. ${prop.description}` : ''} |`);
    if (prop.type === 'object') rows.push(...bodyRows(prop, `${path}.`));
    if (prop.type === 'array' && prop.items?.type === 'object') rows.push(...bodyRows(prop.items, `${path}[].`));
  }
  return rows;
}

export function renderMarkdown(routes: CollectedRoute[]): string {
  const docs = documented(routes);
  const out: string[] = [
    '# API reference',
    '',
    '<!-- Generated by `npm run docs:api -w @stellaros/api` from the server’s routes. Do not edit by hand: a test fails if this file differs from what the code produces. -->',
    '',
    INTRO,
    '',
    '## Before the first call',
    '',
    '- **Try it on your own computer.** `npm run demo -w @stellaros/api` starts a server with a made-up chain and the console at `http://127.0.0.1:8788`. Sign-in links are printed to its log. No Stellar network is contacted; a webhook address you add there is really called.',
    '- **Get an API key.** Sign in to the console as an owner or admin and open **Developers**. The key is shown once.',
    '- **`orgId` is your organisation’s id.** The Developers screen shows it; a signed-in person can also read it from `GET /v1/me`.',
    '- **One open payment per vault.** While a payment is collecting signatures on a vault, proposing another one there answers `409 LANE_FULL`. An API key cannot clear it: approvers finish or reject the first payment, an owner or admin cancels it in the console, or it expires (72 hours unless the server is set otherwise).',
    '- **`Idempotency-Key`.** The same key with the same payment, from the same API key, answers with the original proposal. The same key with a different payment or vault, from another API key or from a person answers `409 IDEMPOTENCY_KEY_REUSED`. No second payment is made either way.',
    `- **States of a proposal.** The API returns ${STATES.filter((s) => !INSIDE_PROPOSE.has(s)).map((s) => `\`${s}\``).join(', ')}. The steps before signing happen inside the propose call and are never returned. ${[...TERMINAL].map((s) => `\`${s}\``).join(', ')} and \`STALE\` do not change again; only \`CONFIRMED\` means paid. \`STALE\` means the vault’s sequence number was used by another transaction: nothing was paid, so propose the payment again with a new \`Idempotency-Key\`.`,
    '',
    'The same reference as an OpenAPI 3.1 document: [`openapi.json`](openapi.json), also served by every server at `GET /v1/openapi.json`. How API keys work: [API_KEYS.md](API_KEYS.md).',
    '',
    '## For programs: the routes that take an API key',
    '',
    'Send the key as `Authorization: Bearer sos_test_…`. Every other route that needs a caller refuses a key with `403 API_KEY_SCOPE`; the routes anyone can call (the sign-in link and its exchange, health, this reference) ignore it.',
    '',
    '| Route | Scope | What it does |',
    '| --- | --- | --- |',
    ...docs.filter((d) => d.doc.auth === 'session-or-key').map(({ route, doc }) => `| [\`${route.method} ${openApiPath(route.url)}\`](#${anchor(route)}) | \`${doc.scope}\` | ${doc.summary} |`),
    '',
    '## All routes',
    '',
  ];
  for (const g of GROUPS) {
    const inGroup = docs.filter((d) => d.doc.group === g.id);
    if (!inGroup.length) continue;
    out.push(`### ${g.title}`, '', g.description, '');
    for (const { route, doc } of inGroup) {
      out.push(`<a id="${anchor(route)}"></a>`, '', `#### \`${route.method} ${openApiPath(route.url)}\``, '', doc.summary, '');
      if (doc.description) out.push(doc.description, '');
      out.push(`- **Who can call it:** ${authText(doc)}${doc.roles ? ` ${doc.roles}` : ''}`);
      for (const h of doc.headers ?? []) out.push(`- **Header \`${h.name}\`** (${h.required ? 'required' : 'optional'}): ${h.description}`);
      for (const q of queryParams(route)) out.push(`- **Query \`${q.name}\`** (${q.required ? 'required' : 'optional'}, ${limitsOf(q.schema)}): ${q.description ?? ''}`);
      out.push(`- **Answers:** \`${doc.success.status.join('` or `')}\`. ${doc.success.description}`, '');
      if (route.body) {
        const rows = bodyRows(route.body as JsonSchema);
        if (rows.length) out.push('| Body field | Required | Value |', '| --- | --- | --- |', ...rows, '');
      }
      if (doc.success.fields) {
        out.push(`| Answer field${doc.success.list ? ' (each item)' : ''} | Meaning |`, '| --- | --- |', ...Object.entries(doc.success.fields).map(([k, v]) => `| \`${k}\` | ${v} |`), '');
      }
      const codes = [...doc.errors].sort((a, b) => ERRORS[a]!.status - ERRORS[b]!.status || a.localeCompare(b));
      if (codes.length) out.push(`Errors: ${codes.map((c) => `\`${ERRORS[c]!.status} ${c}\``).join(', ')}.`, '');
    }
  }
  out.push('## Error codes', '', 'One code, one HTTP status. Any route can also answer `500 INTERNAL`, and `400 BAD_REQUEST`, `413 PAYLOAD_TOO_LARGE` or `415 UNSUPPORTED_MEDIA_TYPE` for a request it cannot read.', '', '| Status | Code | Meaning |', '| --- | --- | --- |');
  for (const code of Object.keys(ERRORS).sort((a, b) => ERRORS[a]!.status - ERRORS[b]!.status || a.localeCompare(b))) out.push(`| ${ERRORS[code]!.status} | \`${code}\` | ${ERRORS[code]!.meaning} |`);
  out.push('');
  return out.join('\n');
}

function anchor(r: CollectedRoute): string {
  return `${r.method.toLowerCase()}-${r.url.replace(/^\//, '').replace(/[/:]+/g, '-')}`;
}
