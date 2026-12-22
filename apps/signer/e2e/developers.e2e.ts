/**
 * Browser end-to-end run of the console's Developers screen (API keys and webhooks), in headless
 * Chromium.
 *
 * The real API with the console, wired as in production (devAuth off, email sign-in links, the
 * 15-minute fresh sign-in rule), over PGlite in a temporary folder and a fake testnet chain, with a
 * mailer that captures emails and a webhook transport that captures what would be sent (nothing
 * leaves this machine).
 *
 *   Ana (approver): no Developers entry, and its address shows nothing.
 *   Cy (owner): creates an API key (shown once; the key really works; closing the box forgets it;
 *   nothing lands in the address bar or browser storage), a key limited to one vault, is asked for a
 *   fresh sign-in when his is older than 15 minutes, and revokes a key (it stops working). Adds a
 *   webhook address (secret shown once), sends a test event (signed with that secret, listed as
 *   delivered), replaces the secret (the next event verifies with the new one only), is refused a
 *   private address, and deletes the address.
 *
 *   npm run e2e:developers -w @stellaros/signer        (SHOTS=dir to save screenshots)
 * It lives beside the registration run because that workspace already has the browser driver. Uses
 * the pre-installed Chromium (PLAYWRIGHT_BROWSERS_PATH) or CHROMIUM_PATH. Not part of `npm run check`,
 * which has no browser.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair } from '@stellar/stellar-sdk';
import { chromium, type Page } from 'playwright-core';
import { readChain, verifyChain } from '@stellaros/audit';
import { FakeChainAccess } from '@stellaros/chain-stellar';
import { createPgliteDb, migrate } from '@stellaros/db';
import { keyRegistrationMessage, sep53Sign } from '@stellaros/kernel';
import { ApiKeyService } from '../../api/src/api-keys.js';
import { buildApp } from '../../api/src/app.js';
import { AuthService, type Mailer } from '../../api/src/auth.js';
import { KernelService } from '../../api/src/service.js';
import { WebhookService, verifyWebhookSignature, type WebhookTransport } from '../../api/src/webhooks.js';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const SHOTS = process.env.SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

function check(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(`CHECK FAILED: ${what}`);
}
const step = (s: string) => console.log(`- ${s}`);
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

class CapturingMailer implements Mailer {
  emails = true;
  readonly links: { to: string; link: string }[] = [];
  async sendLoginLink(to: string, link: string) {
    this.links.push({ to, link });
  }
  async sendNotice() {}
}

const PORT = await freePort();
const CONSOLE = `http://127.0.0.1:${PORT}`;
const built = spawnSync(process.execPath, ['--import', 'tsx', 'build.ts'], { cwd: here('../../console'), stdio: 'inherit' });
if (built.status !== 0) throw new Error('console build failed');

let skewMs = 0;
const now = () => new Date(Date.now() + skewMs);
const dataDir = mkdtempSync(join(tmpdir(), 'developers-e2e-'));
// Whatever happens next (no browser, a taken port, a failed check), the folder goes when the process does.
process.on('exit', () => rmSync(dataDir, { recursive: true, force: true }));
const db = await createPgliteDb(dataDir);
await migrate(db);
const chain = new FakeChainAccess('testnet');
const mailer = new CapturingMailer();
const kernel = new KernelService({ db, chain, now });
const auth = new AuthService(db, mailer, { consoleOrigin: CONSOLE, now, log: () => undefined });
const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
const transport: WebhookTransport = async (req) => {
  sent.push({ url: req.url, headers: req.headers, body: req.body });
  return { status: 200 };
};
const hooks = new WebhookService(db, kernel, { signingKey: 'developers-e2e-webhook-signing-key-0123', transport, now });

const org = await kernel.bootstrapOrg({
  name: 'Acme',
  members: [['Ana', 'approver'], ['Ben', 'approver'], ['Cy', 'owner'], ['Dee', 'admin'], ['Safe', 'admin']].map(([n, role]) => ({ displayName: n!, role: role as never, email: `${n!.toLowerCase()}@acme.test` })),
});
const pid = (name: string) => org.members.find((m) => m.displayName === name)!.personId;
// One vault, so a key can be limited to it.
const signers = { Ana: Keypair.random(), Ben: Keypair.random(), Cy: Keypair.random(), Dee: Keypair.random(), Safe: Keypair.random() };
for (const [name, k] of Object.entries(signers))
  await kernel.registerSigningKey({
    personId: pid(name),
    publicKey: k.publicKey(),
    deviceClass: name === 'Ana' ? 'in_app' : name === 'Safe' ? 'hardware_other' : 'ledger',
    ...(name === 'Safe' ? { signerRole: 'cold_backup' as const } : {}),
    proof: sep53Sign(k, keyRegistrationMessage(pid(name), k.publicKey())),
  });
const vault = Keypair.random();
chain.addAccount({
  address: vault.publicKey(),
  sequence: 100n,
  balanceStroops: 500_000_000n,
  masterWeight: 0,
  thresholds: { low: 4, medium: 4, high: 8 },
  signers: Object.values(signers).map((k, i) => ({ key: k.publicKey(), weight: i < 2 ? 2 : 3, kind: 'ed25519' as const })),
});
const walletId = (await kernel.importVault({ orgId: org.orgId, actor: pid('Cy'), address: vault.publicKey(), purpose: 'operating' })).walletId;

const app = buildApp(kernel, { devAuth: false, auth, consoleOrigin: CONSOLE, cookieSecure: false, consoleDir: here('../../console/dist'), apiKeys: new ApiKeyService(db, kernel, { now }), webhooks: hooks });
await app.listen({ host: '127.0.0.1', port: PORT });
console.log(`console + API on ${CONSOLE}`);

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
const errors: string[] = [];
let failed = false;
try {
  const watch = (p: Page, who: string) => {
    p.on('pageerror', (e) => errors.push(`${who}: ${e.message}`));
    p.on('console', (m) => m.type() === 'error' && !m.text().startsWith('Failed to load resource') && errors.push(`${who}: ${m.text()}`));
  };
  const shot = async (p: Page, name: string) => SHOTS && (await p.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true }));
  const linkFor = async (email: string, before: number) => {
    for (let i = 0; i < 100; i++) {
      await auth.settled();
      const hit = mailer.links.slice(before).findLast((l) => l.to === email);
      if (hit) return hit.link;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`no sign-in link was emailed to ${email}`);
  };
  const signIn = async (page: Page, email: string, name: string, role: string) => {
    const before = mailer.links.length;
    await page.goto(`${CONSOLE}/`);
    await page.locator('#email').fill(email);
    await page.getByRole('button', { name: 'Email me a sign-in link' }).click();
    await page.getByText('If that address belongs to a member').waitFor();
    await page.goto(await linkFor(email, before));
    await page.getByText(`${name} · ${role}`).waitFor();
  };
  /** Call the API from outside the browser with a key, as a customer's server would. */
  const withKey = async (key: string, path: string) => (await fetch(`${CONSOLE}${path}`, { headers: { authorization: `Bearer ${key}` } })).status;
  /** Everything a page could have kept: the address, both storages, the page text and every form value. */
  const kept = (page: Page) =>
    page.evaluate(() =>
      [
        location.href,
        JSON.stringify({ ...localStorage }),
        JSON.stringify({ ...sessionStorage }),
        document.cookie,
        JSON.stringify(history.state),
        window.name,
        document.documentElement.outerHTML, // attributes and hidden elements too
        ...[...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')].map((i) => i.value),
      ].join('\n'),
    );
  /** The secret part of an API key: everything after `sos_test_<8 hex>_` (it may itself contain `_`). */
  const secretOf = (k: string) => k.slice('sos_test_'.length + 9);
  /** Every address the pages asked for and everything they logged: no key or secret may be in either. */
  const said: string[] = [];
  const listen = (p: Page) => {
    p.on('request', (r) => said.push(r.url()));
    p.on('console', (m) => said.push(m.text()));
  };

  // ---- Ana, an approver: no Developers entry.
  const anaCtx = await browser.newContext();
  const ana = await anaCtx.newPage();
  watch(ana, 'ana');
  await signIn(ana, 'ana@acme.test', 'Ana', 'approver');
  check((await ana.getByRole('link', { name: 'Developers' }).count()) === 0, 'an approver has no Developers entry');
  await ana.goto(`${CONSOLE}/#/developers`);
  await ana.getByRole('heading', { name: 'Inbox' }).waitFor();
  check((await ana.getByRole('heading', { name: 'API keys' }).count()) === 0, 'the Developers address shows an approver nothing');
  const anaCookie = (await anaCtx.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
  const refused = await fetch(`${CONSOLE}/v1/orgs/${org.orgId}/api-keys`, { headers: { cookie: anaCookie } });
  check(refused.status === 403, `the API refuses an approver too (got ${refused.status})`);
  await anaCtx.close();
  step('an approver has no Developers screen, and the API refuses the same');

  // ---- Cy, the owner.
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  watch(page, 'cy');
  listen(page);
  let agree = true;
  const asked: string[] = [];
  page.on('dialog', (d) => (asked.push(d.message()), void (agree ? d.accept() : d.dismiss())));
  await signIn(page, 'cy@acme.test', 'Cy', 'owner');
  await page.getByRole('link', { name: 'Developers' }).click();
  const keysPanel = page.locator('[data-panel="api-keys"]');
  const hooksPanel = page.locator('[data-panel="webhooks"]');
  await keysPanel.getByText('No API keys yet.').waitFor();
  check((await page.locator('[data-org-id]').textContent()) === org.orgId, 'the screen shows the organisation id the API addresses need');
  await hooksPanel.getByText('No webhook addresses yet.').waitFor();
  check(await keysPanel.getByRole('button', { name: 'Create API key' }).isDisabled(), 'a key needs a name before it can be created');
  await shot(page, '01-empty');

  // Create a key: shown once, and it works.
  await keysPanel.getByLabel('Name').fill('Payroll system');
  await keysPanel.getByRole('button', { name: 'Create API key' }).click();
  const box = keysPanel.locator('[data-shown-once]');
  await box.waitFor();
  const key = await box.locator('input').inputValue();
  check(/^sos_test_[0-9a-f]{8}_[A-Za-z0-9_-]{43}$/.test(key), 'the new key is shown, in the documented format');
  const prefix = key.slice('sos_test_'.length, 'sos_test_'.length + 8);
  await keysPanel.getByRole('cell', { name: prefix, exact: true }).waitFor();
  check((await withKey(key, `/v1/orgs/${org.orgId}/proposals`)) === 200, 'the key shown reads proposals');
  check((await withKey(key, `/v1/orgs/${org.orgId}/api-keys`)) === 403, 'the key cannot manage keys');
  const stored = JSON.stringify((await db.query('SELECT * FROM api_keys')).rows);
  check(secretOf(key).length === 43 && !stored.includes(secretOf(key)), 'the database holds no key, only its hash');
  await shot(page, '02-key-shown');
  await box.getByRole('button', { name: 'I have saved it' }).click();
  await box.waitFor({ state: 'detached' });
  check(!(await kept(page)).includes(secretOf(key)), 'after closing the box the key is nowhere on the page, in the address or in browser storage');
  await page.reload();
  await page.locator('[data-panel="api-keys"]').getByRole('cell', { name: 'Payroll system' }).waitFor();
  check(!(await kept(page)).includes(secretOf(key)), 'a reload does not bring the key back');
  step('an API key is created, shown once, works, and is forgotten by the page');

  // A key limited to one vault: it cannot read the audit log.
  await keysPanel.getByLabel('Name').fill('Read one vault');
  await keysPanel.getByText('Propose payments', { exact: true }).click();
  await keysPanel.getByText('Limit it to some vaults', { exact: true }).click();
  check(await keysPanel.getByRole('button', { name: 'Create API key' }).isDisabled(), 'a limited key needs at least one vault');
  await keysPanel.locator('form').getByText('operating').click();
  await keysPanel.getByRole('button', { name: 'Create API key' }).click();
  await box.waitFor();
  const limited = await box.locator('input').inputValue();
  check(limited !== key, 'a second key is another key');
  const row = (await db.query<{ scopes: string[]; wallet_ids: string[] | null }>('SELECT scopes, wallet_ids FROM api_keys WHERE name = $1', ['Read one vault'])).rows[0]!;
  check(JSON.stringify(row.scopes) === '["read"]' && JSON.stringify(row.wallet_ids) === JSON.stringify([walletId]), 'the limited key has the scope and the vault that were ticked');
  check((await withKey(limited, `/v1/orgs/${org.orgId}/wallets`)) === 200 && (await withKey(limited, `/v1/orgs/${org.orgId}/audit`)) === 403, 'the limited key reads its vault and not the audit log');
  await box.getByRole('button', { name: 'I have saved it' }).click();
  await keysPanel.getByRole('row', { name: /Read one vault/ }).getByText('operating').waitFor();
  step('a key limited to one vault has exactly that scope and vault');

  // A sign-in older than 15 minutes: no key, a fresh sign-in link instead.
  skewMs += 16 * 60_000;
  const linksBefore = mailer.links.length;
  await keysPanel.getByLabel('Name').fill('Too late');
  await keysPanel.getByRole('button', { name: 'Create API key' }).click();
  await keysPanel.getByText('creating an API key needs a fresh sign-in').waitFor();
  check((await db.query('SELECT 1 FROM api_keys')).rows.length === 2, 'no key was made with a stale sign-in');
  await page.goto(await linkFor('cy@acme.test', linksBefore));
  await page.getByText('Cy · owner').waitFor();
  await page.goto(`${CONSOLE}/#/developers`);
  await keysPanel.getByRole('cell', { name: 'Payroll system' }).waitFor();
  step('a stale sign-in gets a fresh sign-in link, not a key');

  // Revoke: asked first, and saying no changes nothing.
  agree = false;
  await keysPanel.getByRole('row', { name: /Payroll system/ }).getByRole('button', { name: 'Revoke' }).click();
  check(asked.at(-1)?.includes('Revoke the API key "Payroll system"'), 'revoking asks first, naming the key');
  check((await withKey(key, `/v1/orgs/${org.orgId}/proposals`)) === 200, 'saying no leaves the key working');
  agree = true;
  await keysPanel.getByRole('row', { name: /Payroll system/ }).getByRole('button', { name: 'Revoke' }).click();
  await keysPanel.getByText('The key "Payroll system" is revoked.').waitFor();
  await keysPanel.getByRole('row', { name: /Payroll system/ }).getByText('revoked').waitFor();
  check((await keysPanel.getByRole('row', { name: /Payroll system/ }).getByRole('button').count()) === 0, 'a revoked key has no Revoke button');
  check((await withKey(key, `/v1/orgs/${org.orgId}/proposals`)) === 401, 'the revoked key is refused');
  check((await withKey(limited, `/v1/orgs/${org.orgId}/wallets`)) === 200, 'the other key still works');
  await shot(page, '03-keys');
  step('a revoked key stops working; the other does not');

  // ---- Webhooks.
  await hooksPanel.getByLabel('Address').fill('https://10.0.0.5/hook');
  await hooksPanel.getByRole('button', { name: 'Add webhook address' }).click();
  await hooksPanel.getByText('must be a host name, not an IP address').waitFor();
  await hooksPanel.getByLabel('Address').fill('https://printer.internal/hook');
  await hooksPanel.getByRole('button', { name: 'Add webhook address' }).click();
  await hooksPanel.getByText('must be a public host name').waitFor();
  check((await db.query('SELECT 1 FROM webhook_endpoints')).rows.length === 0, 'an IP address and an internal name are refused, each with its reason');
  await hooksPanel.getByLabel('Address').fill('https://hooks.acme-pay.com/in?token=s3cr3t');
  await hooksPanel.getByRole('button', { name: 'Add webhook address' }).click();
  const secretBox = hooksPanel.locator('[data-shown-once]');
  await secretBox.waitFor();
  const secret = await secretBox.locator('input').inputValue();
  check(/^whsec_[A-Za-z0-9_-]{43}$/.test(secret), 'the signing secret is shown, in the documented format');
  await shot(page, '04-secret-shown');
  await secretBox.getByRole('button', { name: 'I have saved it' }).click();
  await secretBox.waitFor({ state: 'detached' });
  check(!(await kept(page)).includes(secret.slice(6)), 'after closing the box the secret is nowhere on the page or in browser storage');
  const hook = hooksPanel.locator('[data-hook]');
  await hook.getByText('https://hooks.acme-pay.com/in?token=s3cr3t').waitFor();
  await hook.getByText('Every event').waitFor();

  // A test event: signed with the secret shown, and listed as delivered.
  await hook.getByRole('button', { name: 'Send a test event' }).click();
  await hooksPanel.getByText('A test event is queued').waitFor();
  await hook.locator('[data-deliveries]').getByText('waiting').waitFor();
  await hooks.tick();
  check(sent.length === 1 && sent[0]!.url === 'https://hooks.acme-pay.com/in?token=s3cr3t', 'one request went to the address');
  check(verifyWebhookSignature(secret, sent[0]!.headers['stellaros-signature']!, sent[0]!.body, { now: now() }), 'it is signed with the secret the screen showed');
  await hook.locator('[data-deliveries]').getByRole('button', { name: 'Refresh' }).click();
  await hook.locator('[data-deliveries]').getByText('delivered (200)').waitFor();
  step('a webhook address is added, its secret shown once, and a test event is signed with it and listed as delivered');

  // Replace the secret: the next event verifies with the new one only.
  await hook.getByRole('button', { name: 'Replace secret' }).click();
  await secretBox.waitFor();
  const secret2 = await secretBox.locator('input').inputValue();
  check(/^whsec_/.test(secret2) && secret2 !== secret, 'a new secret is shown');
  await secretBox.getByRole('button', { name: 'I have saved it' }).click();
  await hook.getByText('secret replaced').waitFor();
  await hook.getByRole('button', { name: 'Send a test event' }).click();
  await hooksPanel.getByText('A test event is queued').waitFor();
  await hooks.tick();
  check(sent.length === 2, 'a second request went out');
  const sig = sent[1]!.headers['stellaros-signature']!;
  check(verifyWebhookSignature(secret2, sig, sent[1]!.body, { now: now() }) && !verifyWebhookSignature(secret, sig, sent[1]!.body, { now: now() }), 'it is signed with the new secret and not the old one');
  await shot(page, '05-webhooks');
  step('the secret is replaced: the next event is signed with the new one only');

  // An address for some events only.
  await hooksPanel.getByLabel('Address').fill('https://hooks.acme-pay.com/confirmed');
  await hooksPanel.getByText('Every event', { exact: true }).last().click();
  check(await hooksPanel.getByRole('button', { name: 'Add webhook address' }).isDisabled(), 'an address for some events needs at least one');
  await hooksPanel.getByText('transaction.confirmed', { exact: true }).click();
  await hooksPanel.getByRole('button', { name: 'Add webhook address' }).click();
  await secretBox.waitFor();
  await secretBox.getByRole('button', { name: 'I have saved it' }).click();
  const chosen = (await db.query<{ events: string[] | null }>("SELECT events FROM webhook_endpoints WHERE url LIKE '%/confirmed'")).rows[0]!;
  check(JSON.stringify(chosen.events) === '["transaction.confirmed"]', 'the second address asks for the one event that was ticked');

  // Delete the first address.
  await hook.filter({ hasText: 'token=s3cr3t' }).getByRole('button', { name: 'Delete' }).click();
  await hooksPanel.getByText('is deleted.').waitFor();
  await hooksPanel.getByText('Deleted: hooks.acme-pay.com').waitFor();
  const live = (await db.query<{ url: string }>('SELECT url FROM webhook_endpoints WHERE deleted_at IS NULL')).rows;
  check(live.length === 1 && live[0]!.url.endsWith('/confirmed'), 'the other address is left');
  check(!(await kept(page)).includes('s3cr3t'), 'the deleted address is shown by its host only');
  step('an address for chosen events is added, and an address is deleted');

  // The audit log has it all, and no key or secret.
  const log = await readChain(db, org.orgId);
  check(verifyChain(log).ok, 'the audit chain verifies');
  const text = JSON.stringify(log);
  const secrets = [secretOf(key), secretOf(limited), secret.slice(6), secret2.slice(6)];
  for (const s of [...secrets, 's3cr3t']) check(!text.includes(s), 'the audit log holds no key, secret or address token');
  for (const s of secrets) check(!said.some((line) => line.includes(s)), 'no key or secret was put in a request address or logged by the page');
  const types = log.map((r) => r.eventType);
  for (const t of ['api_key.created', 'api_key.revoked', 'webhook.created', 'webhook.secret_rotated', 'webhook.deleted']) check(types.includes(t), `the audit log has ${t}`);
  await page.getByRole('link', { name: 'Audit' }).click();
  await page.getByText('Hash chain verified').waitFor();
  step('the audit log records each change, with no key or secret in it');
  await ctx.close();

  // ---- Dee, an admin: the same screen.
  const deeCtx = await browser.newContext();
  const dee = await deeCtx.newPage();
  watch(dee, 'dee');
  await signIn(dee, 'dee@acme.test', 'Dee', 'admin');
  await dee.getByRole('link', { name: 'Developers' }).click();
  await dee.locator('[data-panel="api-keys"]').getByRole('cell', { name: 'Read one vault' }).waitFor();
  await dee.locator('[data-panel="webhooks"]').getByText('https://hooks.acme-pay.com/confirmed').waitFor();
  await deeCtx.close();
  step('an admin sees the same keys and addresses');

  if (errors.length) throw new Error(`page errors:\n${errors.join('\n')}`);
  console.log('developers e2e: PASS');
} catch (e) {
  failed = true;
  console.error(`developers e2e: FAIL\n${(e as Error).stack ?? e}`);
  if (errors.length) console.error(`page errors:\n${errors.join('\n')}`);
} finally {
  await browser.close();
  await app.close();
  await db.close();
  rmSync(dataDir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
