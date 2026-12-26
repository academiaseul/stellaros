/**
 * HTTP API v1 (architecture §12). Thin: authenticate, validate shape, call KernelService, map errors.
 *
 * Authentication: SSO/OIDC is not built yet. In development only, the caller is identified by the
 * `x-dev-person` header. buildApp refuses `devAuth` when NODE_ENV=production.
 */
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { KernelService, ServiceError, type Role } from './service.js';
import { AuthError, type AuthService } from './auth.js';
import { REGISTRATION_STEP_UP_MS, SIGNER_ROLES, type KeyRegistrationService, type RegistrationMethod } from './key-registration.js';
import type { PlanMember, VaultSetupService } from './vault-setup.js';
import type { WebhookService } from './webhooks.js';
import { buildOpenApi, collectRoutes, type CollectedRoute } from './openapi.js';
import { API_KEY_PREFIX, API_KEY_STEP_UP_MS, type ApiKeyScope, type ApiKeyService, type ApiKeyUse } from './api-keys.js';

export interface AppOptions {
  devAuth: boolean;
  logger?: boolean;
  /** Browser origins allowed to call the API (e.g. the signing origin). Exact match only. */
  corsOrigins?: string[];
  /** Magic-link sessions and signing tickets (ADR 019). Without it only dev auth works. */
  auth?: AuthService;
  /** Origin of the console; cookie-authenticated writes must come from it (CSRF defence). */
  consoleOrigin?: string;
  /** Mark the session cookie Secure (true everywhere except local http development). True also sends HSTS. */
  cookieSecure?: boolean;
  /** Built console (apps/console/dist) to serve at / on the same origin. */
  consoleDir?: string;
  /** Origin of the separate signing page, linked from the console. */
  signerOrigin?: string;
  /** Create-vault flow (architecture §7.2). */
  vaultSetup?: VaultSetupService;
  /** Production signing-key registration with one-time links (ADR 023). Needs `auth`. */
  keyRegistration?: KeyRegistrationService;
  /** API keys for systems (developer API). Needs `auth`. */
  apiKeys?: ApiKeyService;
  /** Signed webhooks (developer API). Needs `auth`. */
  webhooks?: WebhookService;
  /** Called once the server is ready, with the routes the API reference is built from. */
  onRoutes?: (routes: CollectedRoute[]) => void;
}

const SESSION_COOKIE = 'sos_session';
function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
}

const uuid = { type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' } as const;
const UUID = new RegExp(uuid.pattern);
const gkey = { type: 'string', pattern: '^G[A-Z2-7]{55}$' } as const;
const amount = { type: 'string', pattern: '^(0|[1-9][0-9]*)(\\.[0-9]+)?$' } as const;

const JSON_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array']);
const jsonTypeOf = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
/**
 * The first value in a JSON body whose type is not the one its schema names, as a sentence for the
 * caller ("body/amount must be a string, not a number"), or undefined when every type is right.
 * Only types are looked at here; patterns, lengths and required fields stay with the validator.
 */
export function wrongJsonType(schema: unknown, value: unknown, path: string): string | undefined {
  if (!schema || typeof schema !== 'object' || value === undefined) return undefined;
  const s = schema as { type?: unknown; properties?: Record<string, unknown>; items?: unknown };
  const got = jsonTypeOf(value);
  if (typeof s.type === 'string' && JSON_TYPES.has(s.type)) {
    const ok = s.type === 'integer' ? got === 'number' && Number.isInteger(value) : got === s.type;
    if (!ok) return `${path} must be ${s.type === 'string' ? 'a string' : s.type === 'number' ? 'a number' : s.type === 'boolean' ? 'a boolean' : `an ${s.type}`}, not ${got === 'null' ? 'null' : got === 'array' || got === 'object' ? `an ${got}` : `a ${got}`}`;
  }
  if (got === 'object' && s.properties) {
    for (const [name, sub] of Object.entries(s.properties)) {
      if (!Object.hasOwn(value as object, name)) continue;
      const wrong = wrongJsonType(sub, (value as Record<string, unknown>)[name], `${path}/${name}`);
      if (wrong) return wrong;
    }
  }
  if (got === 'array' && s.items) {
    for (const [i, item] of (value as unknown[]).entries()) {
      const wrong = wrongJsonType(s.items, item, `${path}/${i}`);
      if (wrong) return wrong;
    }
  }
  return undefined;
}

export function buildApp(service: KernelService, opts: AppOptions): FastifyInstance {
  if (opts.devAuth && process.env.NODE_ENV === 'production') throw new Error('development authentication cannot run in production');
  const app = Fastify({
    logger: opts.logger ?? false,
    bodyLimit: 256 * 1024,
    // An address the framework cannot even parse answers in the same shape as every other error.
    frameworkErrors: (_error, _req, reply) => (reply as unknown as FastifyReply).status(400).send({ error: { code: 'BAD_REQUEST', message: 'malformed URL' } }),
  });

  // Every `:orgId` and `:id` in a path is an id. A route that does not say so itself gets the check
  // here, so a malformed id answers 400 BAD_REQUEST on every route instead of failing in the database.
  app.addHook('onRoute', (r) => {
    const names = [...r.url.matchAll(/:([A-Za-z]+)/g)].map((m) => m[1]!);
    if (!names.length || r.schema?.params) return;
    r.schema = { ...r.schema, params: { type: 'object', properties: Object.fromEntries(names.map((n) => [n, uuid])) } };
  });
  // A POST sent with no body at all is read as {}, like an empty JSON body below, so a route whose
  // body fields are all optional (reject, cancel) does not refuse it.
  app.addHook('preValidation', async (req) => {
    if (req.method === 'POST' && req.body === undefined) req.body = {};
  });
  // A JSON body is checked as it was sent. The framework's validator would otherwise convert a value
  // to the type the route asks for before checking it, so `"amount": 250` (a JSON number, which
  // cannot hold money exactly) became the string "250" and was accepted. Query strings are still
  // converted, because everything in a URL is text.
  app.addHook('preValidation', async (req) => {
    const schema = req.routeOptions.schema?.body;
    const wrong = schema ? wrongJsonType(schema, req.body, 'body') : undefined;
    if (wrong) throw new ServiceError('BAD_REQUEST', 400, wrong);
  });
  // The API reference is built from the routes as they are registered (openapi.ts).
  const routes = collectRoutes(app);
  if (opts.onRoutes) {
    const tell = opts.onRoutes;
    app.addHook('onReady', async () => {
      tell(routes);
    });
  }

  // Treat an empty JSON body as {} (clients often POST without a body); reject malformed JSON with 400.
  // JSON is the only body type: anything else answers 415 UNSUPPORTED_MEDIA_TYPE.
  app.removeContentTypeParser(['application/json', 'text/plain']);
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = typeof body === 'string' ? body.trim() : '';
    if (!text) return done(null, {});
    try {
      done(null, JSON.parse(text));
    } catch {
      done(Object.assign(new Error('request body is not valid JSON'), { statusCode: 400 }), undefined);
    }
  });

  const allowed = new Set(opts.corsOrigins ?? []);
  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin;
    if (typeof origin === 'string' && allowed.has(origin)) {
      reply.header('Access-Control-Allow-Origin', origin);
      reply.header('Vary', 'Origin');
      reply.header('Access-Control-Allow-Headers', 'content-type, authorization, x-dev-person, idempotency-key');
      reply.header('Access-Control-Allow-Methods', 'GET, POST');
      reply.header('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') return reply.status(typeof origin === 'string' && allowed.has(origin) ? 204 : 403).send();
  });

  app.addHook('onSend', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    // Production is https only: browsers that have seen the site once never try plain http again.
    if (opts.cookieSecure === true) reply.header('Strict-Transport-Security', 'max-age=31536000');
  });

  const devPerson = (req: FastifyRequest): string | undefined => {
    const dev = req.headers['x-dev-person'];
    return opts.devAuth && typeof dev === 'string' && UUID.test(dev) ? dev : undefined;
  };
  /** The signing ticket the request authenticates with, if any (the dev header takes precedence). */
  const ticketOf = (req: FastifyRequest): string | undefined => {
    const authz = req.headers.authorization;
    const token = opts.auth && !devPerson(req) && typeof authz === 'string' && authz.startsWith('Bearer ') ? authz.slice(7).trim() : undefined;
    return token?.startsWith(API_KEY_PREFIX) ? undefined : token; // an API key is never a signing ticket
  };
  /** The API key the request carries, if any. */
  const apiKeyOf = (req: FastifyRequest): string | undefined => {
    const authz = req.headers.authorization;
    const token = typeof authz === 'string' && authz.startsWith('Bearer ') ? authz.slice(7).trim() : undefined;
    return token?.startsWith(API_KEY_PREFIX) ? token : undefined;
  };
  /**
   * API keys: a route accepts one only by calling this with the scope it needs. It answers the key's
   * use (who it acts for, its vault limits), or null when the request carries no key. Every other
   * route goes through actor() or roundWrite(), which refuse a key (invariant 3: a key never signs).
   */
  const withApiKey = async (req: FastifyRequest, orgId: string, scope: ApiKeyScope): Promise<ApiKeyUse | null> => {
    const key = apiKeyOf(req);
    if (key === undefined) return null;
    if (!opts.apiKeys) throw new ServiceError('UNAUTHENTICATED', 401, 'API keys are not enabled on this server');
    return opts.apiKeys.use(key, orgId, scope);
  };
  const noApiKey = (req: FastifyRequest) => {
    if (apiKeyOf(req) !== undefined) throw new ServiceError('API_KEY_SCOPE', 403, 'API keys cannot do this');
  };
  /**
   * Who is calling? In order: development header (dev only) → signing ticket (only for its own
   * round's endpoints) → session cookie (console). Cookie-authenticated writes must come from the
   * console origin, so another site cannot ride the cookie (CSRF).
   */
  const actor = async (req: FastifyRequest, scope: { roundId?: string; stepUpWithinMs?: number } = {}): Promise<string> => {
    noApiKey(req);
    const dev = devPerson(req);
    if (dev) return dev;
    const ticket = ticketOf(req);
    if (opts.auth && ticket !== undefined) {
      if (!scope.roundId) throw new ServiceError('TICKET_SCOPE', 403, 'signing tickets only work on their own round');
      return opts.auth.resolveTicket(ticket, scope.roundId);
    }
    const cookie = readCookie(req.headers.cookie, SESSION_COOKIE);
    if (opts.auth && cookie) {
      if (req.method !== 'GET' && opts.consoleOrigin && req.headers.origin !== opts.consoleOrigin)
        throw new ServiceError('BAD_ORIGIN', 403, 'request did not come from the console');
      return opts.auth.resolveSession(cookie, scope.stepUpWithinMs === undefined ? {} : { stepUpWithinMs: scope.stepUpWithinMs });
    }
    throw new ServiceError('UNAUTHENTICATED', 401, 'authentication required');
  };
  /**
   * A write on a round (sign, reject). Made with a signing ticket, it uses the ticket up: one write
   * per ticket (AuthService.writeWithTicket). Otherwise the caller is identified as for any route.
   */
  const roundWrite = async <T>(req: FastifyRequest, roundId: string, write: (personId: string) => Promise<T>): Promise<T> => {
    noApiKey(req);
    const ticket = ticketOf(req);
    if (opts.auth && ticket !== undefined) return opts.auth.writeWithTicket(ticket, roundId, write);
    return write(await actor(req, { roundId }));
  };
  const sessionCookie = (value: string, maxAgeSeconds: number) =>
    `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${opts.cookieSecure === false ? '' : '; Secure'}`;

  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof ServiceError) {
      // The limit is counted per clock minute: say how long until the next one begins.
      if (error.status === 429) void reply.header('retry-after', String(60 - (Math.floor(Date.now() / 1000) % 60)));
      return reply.status(error.status).send({ error: { code: error.code, message: error.message } });
    }
    if (error instanceof AuthError) return reply.status(error.code === 'STEP_UP_REQUIRED' ? 403 : 401).send({ error: { code: error.code, message: error.message } });
    const e = error as { validation?: unknown; statusCode?: number; message: string };
    if (e.validation) return reply.status(400).send({ error: { code: 'BAD_REQUEST', message: e.message } });
    // One code, one status: a body that is too large or not JSON has its own code; anything else the
    // framework refuses before a handler runs is a malformed request.
    if (e.statusCode === 413) return reply.status(413).send({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'the request body is larger than 256 KB' } });
    if (e.statusCode === 415) return reply.status(415).send({ error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'send the request body as application/json' } });
    if (e.statusCode && e.statusCode < 500) return reply.status(400).send({ error: { code: 'BAD_REQUEST', message: e.message } });
    app.log.error(error);
    return reply.status(500).send({ error: { code: 'INTERNAL', message: 'internal error' } });
  });

  // An address that is not a route answers in the same shape as every other error.
  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'no such route' } }));

  // Preflight route so OPTIONS requests reach the CORS hook above (which answers them).
  app.options('/*', async (_req, reply) => reply.status(403).send());

  // ------------------------------------------------------------------------------------------
  // Console (same origin as the API, so the session cookie stays HttpOnly + SameSite=Strict).
  if (opts.consoleDir && existsSync(join(opts.consoleDir, 'index.html'))) {
    const dir = opts.consoleDir;
    const csp = ["default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "connect-src 'self'", "img-src 'self'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'"].join('; ');
    const page = () => readFileSync(join(dir, 'index.html'), 'utf8').replace('{{SIGNER_ORIGIN}}', opts.signerOrigin ?? '');
    const html = async (_req: FastifyRequest, reply: import('fastify').FastifyReply) =>
      reply.header('Content-Security-Policy', csp).header('Referrer-Policy', 'no-referrer').header('X-Frame-Options', 'DENY').type('text/html; charset=utf-8').send(page());
    app.get('/', html);
    app.get('/login', html);
    app.get('/app.js', async (_req, reply) => reply.header('Content-Security-Policy', csp).type('text/javascript; charset=utf-8').send(readFileSync(join(dir, 'app.js'))));
  }

  app.get('/healthz', async () => ({ ok: true }));

  // The API reference for this server's routes, as an OpenAPI 3.1 document. Public: it says nothing
  // that the open-source code does not, and holds no data.
  let reference: unknown;
  app.get('/v1/openapi.json', async () => (reference ??= buildOpenApi(routes)));

  // ------------------------------------------------------------------------------------------
  // Login (ADR 019)
  if (opts.auth) {
    const auth = opts.auth;
    app.post<{ Body: { email: string } }>(
      '/v1/auth/magic-link',
      { schema: { body: { type: 'object', required: ['email'], properties: { email: { type: 'string', minLength: 3, maxLength: 254 } } } } },
      async (req, reply) => {
        // Not awaited: the lookup and the email run in the background, so the answer and its timing
        // are the same whether or not the address is registered (no account enumeration), and a mail
        // provider error never reaches the caller.
        void auth.requestLink(req.body.email);
        return reply.status(202).send({ status: 'If that address belongs to a member, a sign-in link is on its way.' });
      },
    );

    app.post<{ Body: { token: string } }>(
      '/v1/auth/verify',
      { schema: { body: { type: 'object', required: ['token'], properties: { token: { type: 'string', minLength: 20, maxLength: 100 } } } } },
      async (req, reply) => {
        if (opts.consoleOrigin && req.headers.origin !== opts.consoleOrigin) throw new ServiceError('BAD_ORIGIN', 403, 'request did not come from the console');
        const s = await auth.verifyLink(req.body.token);
        reply.header('Set-Cookie', sessionCookie(s.sessionToken, 12 * 3600));
        return { personId: s.personId, expiresAt: s.expiresAt };
      },
    );

    app.post('/v1/auth/logout', async (req, reply) => {
      noApiKey(req);
      const cookie = readCookie(req.headers.cookie, SESSION_COOKIE);
      if (cookie) await auth.revokeSession(cookie);
      reply.header('Set-Cookie', sessionCookie('', 0));
      return { ok: true };
    });

    /**
     * Console → signing origin hand-off: a 15-minute ticket for one round, for the signed-in person,
     * tied to this session (logging out kills it). Only owners, admins and approvers get one.
     */
    app.post<{ Params: { id: string } }>('/v1/rounds/:id/ticket', async (req) => {
      noApiKey(req);
      const cookie = readCookie(req.headers.cookie, SESSION_COOKIE);
      if (!cookie) throw new ServiceError('UNAUTHENTICATED', 401, 'sign in required');
      if (opts.consoleOrigin && req.headers.origin !== opts.consoleOrigin) throw new ServiceError('BAD_ORIGIN', 403, 'request did not come from the console');
      const personId = await auth.resolveSession(cookie);
      await service.requireRoundSigner(personId, req.params.id);
      return auth.issueSigningTicket(personId, req.params.id, cookie);
    });
  }

  // ------------------------------------------------------------------------------------------
  // Signing-key registration (ADR 023): the console asks for a one-time link; the signing page uses it.
  if (opts.auth && opts.keyRegistration) {
    const auth = opts.auth;
    const kr = opts.keyRegistration;
    /**
     * Console only: the session cookie, from the console origin, after a sign-in less than 15
     * minutes old (STEP_UP_REQUIRED otherwise; the console then sends a fresh sign-in link). No
     * Bearer token (no ticket of any kind) and no development header can ask for a link.
     */
    app.post<{ Params: { orgId: string } }>('/v1/orgs/:orgId/key-registration/ticket', { schema: { params: { type: 'object', properties: { orgId: uuid } } } }, async (req, reply) => {
      noApiKey(req);
      if (req.headers.authorization !== undefined) throw new ServiceError('TICKET_SCOPE', 403, 'registration links are issued to a console session only');
      const cookie = readCookie(req.headers.cookie, SESSION_COOKIE);
      if (!cookie) throw new ServiceError('UNAUTHENTICATED', 401, 'sign in required');
      if (!opts.consoleOrigin || req.headers.origin !== opts.consoleOrigin) throw new ServiceError('BAD_ORIGIN', 403, 'request did not come from the console');
      const personId = await auth.resolveSession(cookie, { stepUpWithinMs: REGISTRATION_STEP_UP_MS });
      return reply.status(201).send(await kr.issueTicket(req.params.orgId, personId, cookie));
    });
    /** The registration link, from `Authorization: Bearer <link>`. Its own resolver: never actor(). */
    const registrationLink = (req: FastifyRequest): string => {
      noApiKey(req);
      const a = req.headers.authorization;
      const link = typeof a === 'string' && a.startsWith('Bearer ') ? a.slice(7).trim() : '';
      if (!link) throw new ServiceError('UNAUTHENTICATED', 401, 'registration link required');
      return link;
    };
    app.get('/v1/key-registration', async (req) => kr.get(registrationLink(req)));
    // 201 for a new key; 200 when this person already had it; 409 KEY_TAKEN when it is someone else's.
    // publicKey is checked by the service (not by pattern here) so that a pasted secret key gets its
    // own answer (SECRET_KEY) instead of a generic one.
    app.post<{ Body: { publicKey: string; method: RegistrationMethod; declaredHardware?: boolean; proof: string } }>(
      '/v1/key-registration',
      {
        schema: {
          body: {
            type: 'object',
            required: ['publicKey', 'method', 'proof'],
            additionalProperties: false,
            properties: {
              publicKey: { type: 'string', minLength: 1, maxLength: 100 },
              method: { enum: ['in_app', 'freighter', 'pasted'] },
              declaredHardware: { type: 'boolean' },
              proof: { type: 'string', minLength: 80, maxLength: 100 },
            },
          },
        },
      },
      async (req, reply) => {
        const r = await kr.register(registrationLink(req), req.body);
        return reply.status(r.status === 'registered' ? 201 : 200).send(r);
      },
    );
  }

  // keyAlertsEmailed: whether this server emails new-key alerts, so the console's Team page does not
  // promise an email that the log mailer (ALLOW_LOG_MAILER=1) never sends.
  app.get('/v1/me', async (req) => ({ ...(await service.me(await actor(req))), keyAlertsEmailed: opts.keyRegistration?.alertsEmailed ?? false }));
  app.get<{ Params: { orgId: string } }>('/v1/orgs/:orgId/wallets', async (req) => {
    const key = await withApiKey(req, req.params.orgId, 'read');
    const wallets = await service.listWallets(req.params.orgId, key ? key.personId : await actor(req));
    return key?.walletIds ? wallets.filter((w) => key.walletIds!.includes(w.walletId)) : wallets;
  });
  app.get<{ Params: { orgId: string } }>('/v1/orgs/:orgId/members', async (req) => service.listMembers(req.params.orgId, await actor(req)));

  // ------------------------------------------------------------------------------------------
  // Create a vault (architecture §7.2): plan in the console, key generation + signing on the signing origin.
  if (opts.vaultSetup) {
    const vs = opts.vaultSetup;
    const membersSchema = {
      type: 'array',
      minItems: 3,
      maxItems: 20,
      items: { type: 'object', required: ['personId', 'publicKey', 'role'], properties: { personId: uuid, publicKey: gkey, role: { enum: ['owner', 'admin', 'approver', 'cold_backup'] } } },
    } as const;
    app.post<{ Params: { orgId: string }; Body: { members: PlanMember[] } }>(
      '/v1/orgs/:orgId/vaults/plan',
      { schema: { body: { type: 'object', required: ['members'], properties: { members: membersSchema } } } },
      async (req) => vs.plan(req.params.orgId, await actor(req), req.body.members),
    );
    app.post<{ Params: { orgId: string }; Body: { purpose: 'reserve' | 'operating' | 'ramp_gateway'; members: PlanMember[] } }>(
      '/v1/orgs/:orgId/vaults/setup',
      { schema: { body: { type: 'object', required: ['purpose', 'members'], properties: { purpose: { enum: ['reserve', 'operating', 'ramp_gateway'] }, members: membersSchema } } } },
      async (req, reply) => reply.status(201).send(await vs.issueTicket(req.params.orgId, await actor(req), req.body.purpose, req.body.members)),
    );
    const setupTicket = (req: FastifyRequest) => {
      noApiKey(req);
      const a = req.headers.authorization;
      if (typeof a !== 'string' || !a.startsWith('Bearer ')) throw new ServiceError('UNAUTHENTICATED', 401, 'vault setup link required');
      return a.slice(7).trim();
    };
    app.get('/v1/vault-setup', async (req) => vs.get(setupTicket(req)));
    app.post<{ Body: { publicKey: string } }>(
      '/v1/vault-setup/fund',
      { schema: { body: { type: 'object', required: ['publicKey'], properties: { publicKey: gkey } } } },
      async (req) => vs.fund(setupTicket(req), req.body.publicKey),
    );
    app.post('/v1/vault-setup/build', async (req) => vs.build(setupTicket(req)));
    app.post<{ Body: { signedXdr: string } }>(
      '/v1/vault-setup/submit',
      { schema: { body: { type: 'object', required: ['signedXdr'], properties: { signedXdr: { type: 'string', minLength: 40, maxLength: 20000 } } } } },
      async (req) => vs.submit(setupTicket(req), req.body.signedXdr),
    );
  }
  app.post<{ Params: { orgId: string }; Body: { email: string; displayName: string; role: Role } }>(
    '/v1/orgs/:orgId/members',
    {
      schema: {
        body: {
          type: 'object',
          required: ['email', 'displayName', 'role'],
          properties: { email: { type: 'string', minLength: 3, maxLength: 254 }, displayName: { type: 'string', minLength: 1, maxLength: 120 }, role: { enum: ['owner', 'admin', 'approver', 'preparer', 'viewer', 'developer'] } },
        },
      },
    },
    async (req, reply) => {
      // Adding someone who can hold a vault key needs a sign-in less than 15 minutes old, like asking
      // for a registration link (ADR 023). Otherwise an old owner or admin cookie could add a
      // look-alike person with the thief's own email, sign in as them and register a key.
      const stepUp = SIGNER_ROLES.includes(req.body.role) ? { stepUpWithinMs: REGISTRATION_STEP_UP_MS } : {};
      return reply.status(201).send(await service.inviteMember({ ...req.body, orgId: req.params.orgId, actor: await actor(req, stepUp) }));
    },
  );
  app.get<{ Params: { orgId: string }; Querystring: { limit?: number; before?: string } }>(
    '/v1/orgs/:orgId/proposals',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 100, description: 'How many proposals to return. Default 50.' },
            before: { ...uuid, description: 'The `proposalId` of the last proposal of the page before: the list continues with the ones older than it.' },
          },
        },
      },
    },
    async (req) => {
      const key = await withApiKey(req, req.params.orgId, 'read');
      return service.listProposals(req.params.orgId, key ? key.personId : await actor(req), key?.walletIds ?? undefined, req.query.limit ?? 50, req.query.before);
    },
  );

  if (opts.devAuth) {
    app.post<{ Body: { name: string; members: { displayName: string; role: Role; email?: string }[] } }>(
      '/v1/dev/orgs',
      {
        schema: {
          body: {
            type: 'object',
            required: ['name', 'members'],
            properties: {
              name: { type: 'string', minLength: 1, maxLength: 120 },
              members: {
                type: 'array',
                minItems: 1,
                items: {
                  type: 'object',
                  required: ['displayName', 'role'],
                  properties: { displayName: { type: 'string', minLength: 1 }, role: { enum: ['owner', 'admin', 'approver', 'preparer', 'viewer', 'developer'] }, email: { type: 'string', maxLength: 254 } },
                },
              },
            },
          },
        },
      },
      async (req, reply) => reply.status(201).send(await service.bootstrapOrg(req.body)),
    );
  }

  // Development only (D4): the device class and signer role are whatever the caller says, and a
  // session cookie alone would skip the registration link's fresh sign-in. Production registers keys
  // with a registration link (/v1/key-registration above).
  if (opts.devAuth) {
    app.post<{ Body: { publicKey: string; deviceClass: 'ledger' | 'hardware_other' | 'external_wallet' | 'in_app'; signerRole?: 'owner' | 'admin' | 'approver' | 'cold_backup'; proof: string } }>(
      '/v1/signing-keys',
      {
        schema: {
          body: {
            type: 'object',
            required: ['publicKey', 'deviceClass', 'proof'],
            properties: {
              publicKey: gkey,
              deviceClass: { enum: ['ledger', 'hardware_other', 'external_wallet', 'in_app'] },
              signerRole: { enum: ['owner', 'admin', 'approver', 'cold_backup'] },
              proof: { type: 'string', minLength: 80, maxLength: 100 },
            },
          },
        },
      },
      // 201 for a new key; 200 when this person already registered it (registering again is harmless);
      // 409 KEY_TAKEN when it belongs to someone else.
      async (req, reply) => {
        const personId = await actor(req);
        const { publicKey, deviceClass, signerRole, proof } = req.body;
        const { status } = await service.registerSigningKey({ personId, publicKey, deviceClass, proof, ...(signerRole !== undefined ? { signerRole } : {}) });
        return reply.status(status === 'registered' ? 201 : 200).send({ publicKey: req.body.publicKey, status });
      },
    );
  }

  app.post<{ Params: { orgId: string }; Body: { address: string; purpose: 'reserve' | 'operating' | 'ramp_gateway' } }>(
    '/v1/orgs/:orgId/wallets/import',
    {
      schema: {
        params: { type: 'object', properties: { orgId: uuid } },
        body: { type: 'object', required: ['address', 'purpose'], properties: { address: gkey, purpose: { enum: ['reserve', 'operating', 'ramp_gateway'] } } },
      },
    },
    async (req, reply) => reply.status(201).send(await service.importVault({ ...req.body, orgId: req.params.orgId, actor: await actor(req) })),
  );

  app.post<{
    Params: { orgId: string };
    Body: { walletId: string; destination: string; asset: { code: string; issuer?: string }; amount: string; memo?: string };
  }>(
    '/v1/orgs/:orgId/proposals',
    {
      schema: {
        params: { type: 'object', properties: { orgId: uuid } },
        body: {
          type: 'object',
          required: ['walletId', 'destination', 'asset', 'amount'],
          properties: {
            walletId: uuid,
            destination: { type: 'string', minLength: 56, maxLength: 69 },
            asset: { type: 'object', required: ['code'], properties: { code: { type: 'string', minLength: 1, maxLength: 12 }, issuer: gkey } },
            amount,
            memo: { type: 'string', maxLength: 28, description: 'Also at most 28 bytes of UTF-8: a letter with an accent takes 2 bytes and an emoji 4. Over 28 characters answers `BAD_REQUEST`; within 28 characters but over 28 bytes answers `MEMO_TOO_LONG`.' },
          },
        },
      },
    },
    async (req, reply) => {
      // Who is calling comes first, so a bad key answers 401 before anything else is looked at.
      const key = await withApiKey(req, req.params.orgId, 'propose');
      const who = key ? key.personId : await actor(req);
      const idem = req.headers['idempotency-key'];
      if (typeof idem !== 'string' || idem.length < 8 || idem.length > 128) throw new ServiceError('IDEMPOTENCY_KEY_REQUIRED', 400, 'send an Idempotency-Key header (8–128 chars)');
      // Named fields only: nothing in the body can set the organisation, the actor, the key or the origin.
      const { walletId, destination, asset, amount, memo } = req.body;
      if (key) opts.apiKeys!.requireWallet(key, walletId);
      const propose = () => service.proposePayment({
        orgId: req.params.orgId,
        actor: who,
        ...(key ? { apiKey: { id: key.keyId, prefix: key.prefix } } : {}),
        idempotencyKey: idem,
        origin: 'api',
        walletId,
        destination,
        amount,
        ...(memo !== undefined ? { memo } : {}),
        asset: asset.code === 'XLM' && !asset.issuer ? { code: 'XLM' } : { code: asset.code, issuer: asset.issuer ?? '' },
      });
      // The same idempotency key twice at the same moment (a client that timed out and sent again
      // while the first request was still running): both find no earlier proposal, and the second
      // then loses, on the vault's one open payment run or on the database's unique rule. Asked once
      // more, it finds the first one's proposal and answers as any repeat does. A vault that really
      // is busy with another payment gives the same refusal the second time.
      const result = await propose().catch((e: unknown) => {
        const pg = e as { code?: unknown; constraint?: unknown; message?: unknown };
        const lostRace = (e instanceof ServiceError && e.code === 'LANE_FULL') || (pg?.code === '23505' && /idempotency/.test(`${String(pg.constraint ?? '')} ${String(pg.message ?? '')}`));
        if (lostRace) return propose();
        throw e;
      });
      return reply.status(201).send(result);
    },
  );

  app.get<{ Params: { orgId: string; id: string } }>('/v1/orgs/:orgId/proposals/:id', async (req) => {
    const key = await withApiKey(req, req.params.orgId, 'read');
    if (key) await opts.apiKeys!.requireProposal(key, req.params.id);
    return service.getProposal(req.params.orgId, key ? key.personId : await actor(req), req.params.id);
  });

  app.get<{ Params: { id: string } }>('/v1/rounds/:id', async (req) => service.getRound(await actor(req, { roundId: req.params.id }), req.params.id));

  app.post<{ Params: { id: string }; Body: { publicKey: string; signature: string } }>(
    '/v1/rounds/:id/signatures',
    {
      schema: {
        body: { type: 'object', required: ['publicKey', 'signature'], properties: { publicKey: gkey, signature: { type: 'string', minLength: 80, maxLength: 100 } } },
      },
    },
    async (req) => roundWrite(req, req.params.id, (actor) => service.addSignature({ ...req.body, actor, roundId: req.params.id })),
  );

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    '/v1/rounds/:id/reject',
    { schema: { params: { type: 'object', properties: { id: uuid } }, body: { type: 'object', properties: { reason: { type: 'string', maxLength: 500 } } } } },
    async (req) => roundWrite(req, req.params.id, (actor) => service.rejectRound({ actor, roundId: req.params.id, ...(req.body?.reason ? { reason: req.body.reason } : {}) })),
  );

  /**
   * An owner or admin stops an open round from the console. Session cookie from the console origin
   * only: actor() refuses a signing ticket here (TICKET_SCOPE), because a ticket is for signing.
   */
  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    '/v1/rounds/:id/cancel',
    { schema: { params: { type: 'object', properties: { id: uuid } }, body: { type: 'object', properties: { reason: { type: 'string', maxLength: 500 } } } } },
    async (req) => service.cancelRound({ actor: await actor(req), roundId: req.params.id, ...(req.body?.reason ? { reason: req.body.reason } : {}) }),
  );

  // Development and tests only: it checks no organisation. In production the worker in server.ts
  // calls service.confirmPending directly.
  if (opts.devAuth) {
    app.post<{ Params: { id: string } }>('/v1/rounds/:id/confirm', async (req) => {
      await actor(req);
      return service.confirmRound(req.params.id);
    });
  }

  app.get<{ Params: { orgId: string }; Querystring: { after?: number; limit?: number } }>(
    '/v1/orgs/:orgId/audit',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: {
            after: { type: 'integer', minimum: 0, maximum: 2147483647, description: 'Return the records after this sequence number (0 for the beginning). Asks for one page instead of the whole log.' },
            limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'How many records a page holds. Default 1000. Asks for one page instead of the whole log.' },
          },
        },
      },
    },
    async (req) => {
      const key = await withApiKey(req, req.params.orgId, 'read');
      // The audit log covers the whole organisation: a key limited to some vaults cannot read it.
      if (key?.walletIds) throw new ServiceError('API_KEY_SCOPE', 403, 'an API key limited to some vaults cannot read the audit log');
      const who = key ? key.personId : await actor(req);
      if (req.query.after === undefined && req.query.limit === undefined) return service.auditTrail(req.params.orgId, who);
      return service.auditPage(req.params.orgId, who, req.query.after ?? 0, req.query.limit ?? 1000);
    },
  );

  // ------------------------------------------------------------------------------------------
  // API keys for systems. Managed from the console only: a session cookie from the console origin,
  // never a Bearer token of any kind, so a key can never create, list or revoke keys.
  /**
   * A console session and nothing else: the session cookie, from the console origin for writes,
   * never a Bearer token of any kind. For what is managed from the console only (API keys, webhooks).
   */
  const consoleSession = async (req: FastifyRequest, stepUpWithinMs?: number): Promise<string> => {
    noApiKey(req);
    if (req.headers.authorization !== undefined) throw new ServiceError('API_KEY_SCOPE', 403, 'this is managed from a console session only');
    const dev = devPerson(req);
    if (dev) return dev;
    const cookie = readCookie(req.headers.cookie, SESSION_COOKIE);
    if (!opts.auth || !cookie) throw new ServiceError('UNAUTHENTICATED', 401, 'sign in required');
    if (req.method !== 'GET' && (!opts.consoleOrigin || req.headers.origin !== opts.consoleOrigin)) throw new ServiceError('BAD_ORIGIN', 403, 'request did not come from the console');
    return opts.auth.resolveSession(cookie, stepUpWithinMs === undefined ? {} : { stepUpWithinMs });
  };
  if (opts.auth && opts.apiKeys) {
    const keys = opts.apiKeys;
    app.get<{ Params: { orgId: string } }>('/v1/orgs/:orgId/api-keys', { schema: { params: { type: 'object', properties: { orgId: uuid } } } }, async (req) => keys.list(req.params.orgId, await consoleSession(req)));
    app.post<{ Params: { orgId: string }; Body: { name: string; scopes: ApiKeyScope[]; walletIds?: string[] } }>(
      '/v1/orgs/:orgId/api-keys',
      {
        schema: {
          params: { type: 'object', properties: { orgId: uuid } },
          body: {
            type: 'object',
            required: ['name', 'scopes'],
            additionalProperties: false,
            properties: {
              name: { type: 'string', minLength: 1, maxLength: 80 },
              scopes: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string', enum: ['propose', 'read'] } },
              walletIds: { type: 'array', minItems: 1, maxItems: 50, items: uuid },
            },
          },
        },
      },
      // A sign-in less than 15 minutes old (STEP_UP_REQUIRED otherwise), as for a registration link.
      async (req, reply) => reply.status(201).send(await keys.create({ ...req.body, orgId: req.params.orgId, actor: await consoleSession(req, API_KEY_STEP_UP_MS) })),
    );
    app.post<{ Params: { orgId: string; id: string } }>(
      '/v1/orgs/:orgId/api-keys/:id/revoke',
      { schema: { params: { type: 'object', properties: { orgId: uuid, id: uuid } } } },
      async (req) => keys.revoke(req.params.orgId, await consoleSession(req), req.params.id),
    );
  }

  // ------------------------------------------------------------------------------------------
  // Signed webhooks. Managed from the console only, like API keys: a key can never add an address
  // that would then be told about every payment.
  if (opts.auth && opts.webhooks) {
    const hooks = opts.webhooks;
    const org = { type: 'object', properties: { orgId: uuid } } as const;
    const one = { type: 'object', properties: { orgId: uuid, id: uuid } } as const;
    app.get<{ Params: { orgId: string } }>('/v1/orgs/:orgId/webhooks', { schema: { params: org } }, async (req) => hooks.list(req.params.orgId, await consoleSession(req)));
    app.post<{ Params: { orgId: string }; Body: { url: string; events?: string[] } }>(
      '/v1/orgs/:orgId/webhooks',
      {
        schema: {
          params: org,
          body: {
            type: 'object',
            required: ['url'],
            additionalProperties: false,
            properties: { url: { type: 'string', minLength: 10, maxLength: 2000 }, events: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', maxLength: 40 } } },
          },
        },
      },
      // A sign-in less than 15 minutes old (STEP_UP_REQUIRED otherwise), as for an API key. Named
      // fields only: nothing in the body can set the organisation or the person.
      async (req, reply) => {
        const actor = await consoleSession(req, hooks.stepUpMs);
        const { url, events } = req.body;
        return reply.status(201).send(await hooks.create({ orgId: req.params.orgId, actor, url, ...(events !== undefined ? { events } : {}) }));
      },
    );
    app.post<{ Params: { orgId: string; id: string } }>('/v1/orgs/:orgId/webhooks/:id/delete', { schema: { params: one } }, async (req) => hooks.remove(req.params.orgId, await consoleSession(req), req.params.id));
    // A new secret is as sensitive as a new address: a sign-in less than 15 minutes old.
    app.post<{ Params: { orgId: string; id: string } }>('/v1/orgs/:orgId/webhooks/:id/rotate-secret', { schema: { params: one } }, async (req) =>
      hooks.rotateSecret(req.params.orgId, await consoleSession(req, hooks.stepUpMs), req.params.id),
    );
    app.post<{ Params: { orgId: string; id: string } }>('/v1/orgs/:orgId/webhooks/:id/test', { schema: { params: one } }, async (req, reply) =>
      reply.status(202).send(await hooks.test(req.params.orgId, await consoleSession(req), req.params.id)),
    );
    app.get<{ Params: { orgId: string; id: string } }>('/v1/orgs/:orgId/webhooks/:id/deliveries', { schema: { params: one } }, async (req) => hooks.deliveries(req.params.orgId, await consoleSession(req), req.params.id));
  }

  return app;
}
