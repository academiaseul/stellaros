/**
 * Production entry for the testnet pilot (ADR 020: Render's free plan with Neon's free Postgres, see
 * render.yaml; Railway, see railway.json, works the same way). Configured only by environment:
 *
 *   DATABASE_URL           Postgres connection string (Neon's, pasted as Neon shows it; or Railway's reference).
 *                          Without it: PGlite in PGLITE_DIR.
 *   DATABASE_SSL           unset or "0": TLS only as the URL says (Neon's sslmode=require is enforced as a
 *                          verified connection; no TLS on Railway's private network).
 *                          "1": TLS, and the server certificate must verify against the system's trusted CAs.
 *                          "no-verify": TLS without checking the certificate (logs a warning at startup);
 *                          only for a provider whose certificate cannot be verified.
 *                          With "1" or "no-verify", leave sslmode=… out of DATABASE_URL (node-postgres would
 *                          let the URL win silently); the server refuses to start if both are set.
 *   STELLAR_NETWORK        "testnet" (the only network allowed until the mainnet security review).
 *   STELLAR_RPC_URLS       comma-separated RPC endpoints; ≥2 independent providers recommended.
 *   PUBLIC_ORIGIN          https://<this service>; the console is served here. On Render it may be left unset:
 *                          the server then uses Render's own address (RENDER_EXTERNAL_URL).
 *   SIGNER_ORIGIN          https://<signing page origin> (separate site), exactly, no trailing slash: a
 *                          subdomain of academiaseul.com, e.g. https://sign.academiaseul.com (D3). It is
 *                          permanent: in-app keys live in the browser storage of that address.
 *   RESEND_API_KEY, MAIL_FROM   e.g. MAIL_FROM="Treasury Console <login@academiaseul.com>".
 *   ALLOW_LOG_MAILER=1     pilot-only escape hatch when RESEND_API_KEY and MAIL_FROM are not set: sign-in links
 *                          and new-key alerts are printed to the server log and no email is sent (the signing
 *                          page is told that no alert email went out: alertsEmailed false).
 *   BOOTSTRAP_ORG_NAME, BOOTSTRAP_OWNER_EMAIL, BOOTSTRAP_OWNER_NAME   create the first org on an empty database.
 *   PILOT_ALLOW_DECLARED_HARDWARE   unset or "0" (default): off. "1": pilot-only (ADR 023, D1). A Freighter
 *                          or pasted key may then be registered as "hardware, declared, NOT verified"
 *                          (never an in-app key), and such keys count as hardware for the cold-backup
 *                          rule C5. Turning it off again: no new declared keys, and vaults whose cold
 *                          backup was only declared fail C5 (they show as read-only in the console and
 *                          take no new payments; payment rounds already open can still finish).
 *                          Remove it before design partners. Any other value stops the server at startup.
 *   WEBHOOK_SIGNING_KEY    turns signed webhooks on: at least 32 random characters (Render can generate it).
 *                          Each address's signing secret is derived from it and never stored, so changing
 *                          it changes every secret. It signs notifications only: it is not a Stellar key
 *                          and can sign no transaction. Unset: no webhook routes, nothing is sent.
 *   PORT                   set by the platform.
 */
import { fileURLToPath } from 'node:url';
import { QuorumChainAccess, RpcChainAccess, type ChainAccess } from '@stellaros/chain-stellar';
import { createPgliteDb, migrate, type Db } from '@stellaros/db';
import { createPgDb } from '@stellaros/db/pg';
import { buildApp } from './app.js';
import { AuthService, ConsoleMailer, ResendMailer, type Mailer } from './auth.js';
import { KeyRegistrationService, parseDeclaredHardwareSwitch } from './key-registration.js';
import { ApiKeyService } from './api-keys.js';
import { WebhookService } from './webhooks.js';
import { createWebhookTransport } from './webhook-transport.js';
import { KernelService } from './service.js';
import { VaultSetupService } from './vault-setup.js';

const env = (k: string, fallback?: string) => process.env[k]?.trim() || fallback;
const fail = (msg: string): never => {
  console.error(`CONFIG ERROR: ${msg}`);
  process.exit(1);
};

const network = env('STELLAR_NETWORK', 'testnet');
if (network !== 'testnet') fail('only STELLAR_NETWORK=testnet is allowed until the mainnet security review and KMS fee-key setup are done');
// On Render, the service's own address (RENDER_EXTERNAL_URL, e.g. https://treasury-api.onrender.com) when
// PUBLIC_ORIGIN is not set.
const publicOrigin = env('PUBLIC_ORIGIN') ?? env('RENDER_EXTERNAL_URL') ?? fail('PUBLIC_ORIGIN is required (e.g. https://treasury-api.onrender.com)');
const signerOrigin = env('SIGNER_ORIGIN') ?? fail('SIGNER_ORIGIN is required (the separate signing page)');
// Browsers compare origins exactly (CORS), so "https://sign.example.com/" would silently lock the
// signing page out. Refuse anything but a bare https origin.
const isHttpsOrigin = (s: string) => {
  try {
    const u = new URL(s);
    return u.protocol === 'https:' && u.origin === s;
  } catch {
    return false;
  }
};
// The console's origin is compared exactly too (the Origin check on cookie writes, the sign-in link).
if (!isHttpsOrigin(publicOrigin)) fail('PUBLIC_ORIGIN must be an https origin with no path or trailing slash, e.g. https://treasury-api.onrender.com');
if (!isHttpsOrigin(signerOrigin)) fail('SIGNER_ORIGIN must be an https origin with no path or trailing slash, e.g. https://sign.academiaseul.com');
const allowDeclaredHardware = (() => {
  try {
    return parseDeclaredHardwareSwitch(process.env.PILOT_ALLOW_DECLARED_HARDWARE);
  } catch (e) {
    return fail((e as Error).message);
  }
})();
if (allowDeclaredHardware)
  console.warn(
    [
      '!!! WARNING: PILOT_ALLOW_DECLARED_HARDWARE=1 !!!',
      'Keys whose hardware is only DECLARED (not verified) can be registered, and they count as hardware',
      'for the cold-backup rule (C5). Internal testnet smoke tests only: turn it off before design partners.',
    ].join('\n'),
  );

const rpcUrls = (env('STELLAR_RPC_URLS', 'https://soroban-testnet.stellar.org') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const providers = rpcUrls.map((u) => new RpcChainAccess('testnet', u));
if (providers.length === 1) {
  console.warn('WARNING: one RPC provider configured; cross-checks run against the same endpoint twice. Configure two independent providers before real pilots.');
  providers.push(new RpcChainAccess('testnet', rpcUrls[0]!));
}
const chain: ChainAccess = new QuorumChainAccess(providers);

let db: Db;
const dbUrl = env('DATABASE_URL');
if (dbUrl) {
  const sslEnv = env('DATABASE_SSL', '0');
  if (!['0', '1', 'no-verify'].includes(sslEnv!)) fail('DATABASE_SSL must be 0, 1 or no-verify');
  if (sslEnv === 'no-verify') console.warn('WARNING: DATABASE_SSL=no-verify: the database connection is encrypted but its certificate is not checked, so a machine on the network path could impersonate the database.');
  const ssl = sslEnv === '1' ? true : sslEnv === 'no-verify' ? ('no-verify' as const) : false;
  db = (() => {
    try {
      return createPgDb(dbUrl, { ssl });
    } catch (e) {
      return fail((e as Error).message);
    }
  })();
} else {
  console.warn('WARNING: DATABASE_URL not set; using PGlite on local disk (development only).');
  db = await createPgliteDb(env('PGLITE_DIR', './.data/pglite'));
}
const ran = await migrate(db);
if (ran.length) console.log(`migrations applied: ${ran.join(', ')}`);

let mailer: Mailer;
const resendKey = env('RESEND_API_KEY');
const mailFrom = env('MAIL_FROM');
if (resendKey && mailFrom) mailer = new ResendMailer(resendKey, mailFrom);
else if (env('ALLOW_LOG_MAILER') === '1') {
  console.warn('WARNING: ALLOW_LOG_MAILER=1 — sign-in links and new-key alerts are printed to the server log and no email is sent. Pilot setup only; anyone with log access can sign in as anyone.');
  mailer = new ConsoleMailer();
} else fail('set RESEND_API_KEY and MAIL_FROM (or ALLOW_LOG_MAILER=1 for a first private setup)');

const service = new KernelService({ db, chain, allowDeclaredHardware });
const auth = new AuthService(db, mailer!, { consoleOrigin: publicOrigin });
// Reads the declared-hardware switch from `service`, as VaultSetupService does: one switch for all.
const keyRegistration = new KeyRegistrationService(db, service, mailer!);
const apiKeys = new ApiKeyService(db, service);
const webhookKey = env('WEBHOOK_SIGNING_KEY');
if (webhookKey && webhookKey.length < 32) fail('WEBHOOK_SIGNING_KEY must be at least 32 characters');
const webhooks = webhookKey ? new WebhookService(db, service, { signingKey: webhookKey, transport: createWebhookTransport() }) : undefined;

// First start on an empty database: create the pilot org and its owner.
const orgCount = Number((await db.query<{ n: string }>('SELECT count(*)::text AS n FROM orgs')).rows[0]?.n ?? 0);
const bootName = env('BOOTSTRAP_ORG_NAME');
const bootEmail = env('BOOTSTRAP_OWNER_EMAIL');
if (orgCount === 0 && bootName && bootEmail) {
  const org = await service.bootstrapOrg({ name: bootName, members: [{ displayName: env('BOOTSTRAP_OWNER_NAME', bootEmail)!, role: 'owner', email: bootEmail }] });
  console.log(`bootstrapped org "${bootName}" (${org.orgId}) with owner ${bootEmail}`);
}

const app = buildApp(service, {
  devAuth: false,
  logger: true,
  auth,
  consoleOrigin: publicOrigin,
  cookieSecure: true,
  consoleDir: fileURLToPath(new URL('../../console/dist', import.meta.url)),
  signerOrigin,
  corsOrigins: [signerOrigin],
  vaultSetup: new VaultSetupService(db, chain, service),
  keyRegistration,
  apiKeys,
  ...(webhooks ? { webhooks } : {}),
});

/**
 * Background worker, every 3 s: expire open rounds past their time limit and recover submissions
 * interrupted by a restart (sweep), then resolve submitted rounds by hash (confirmPending). One pass
 * at a time; every step is guarded in the database, so a second worker would also be safe.
 */
let pass: Promise<void> | null = null;
const worker = setInterval(() => {
  pass ??= (async () => {
    await service.sweep().catch((e) => app.log.error(e));
    await service.confirmPending().catch((e) => app.log.error(e));
  })().finally(() => (pass = null));
}, 3000);
/**
 * Webhooks have their own pass, so a slow receiver never delays expiry or confirmation. Like the
 * worker above, it sleeps with the service on a free plan: deliveries then wait until it wakes.
 */
let sending: Promise<void> | null = null;
const sender = webhooks
  ? setInterval(() => {
      sending ??= webhooks
        .tick()
        .then(() => undefined)
        .catch((e) => app.log.error(e))
        .finally(() => (sending = null));
    }, 3000)
  : null;
const shutdown = async () => {
  clearInterval(worker);
  if (sender) clearInterval(sender);
  await pass;
  await sending;
  await app.close();
  await auth.settled(); // sign-in emails still being sent (each gives up after 10 s)
  await keyRegistration.settled(); // new-key alert emails, likewise
  await db.close();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());

await app.listen({ host: '0.0.0.0', port: Number(env('PORT', '8788')) });
console.log(`treasury API + console on ${publicOrigin} (network: ${network}, signer: ${signerOrigin}, declared hardware: ${allowDeclaredHardware ? 'ON' : 'off'}, webhooks: ${webhooks ? 'on' : 'off'})`);
