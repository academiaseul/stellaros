/**
 * Browser end-to-end run of production signing-key registration (ADR 023), in headless Chromium.
 *
 * The real API with the console, wired as in production (devAuth off, email sign-in links, one-time
 * registration links), over PGlite in a temporary folder and a fake testnet chain, with a mailer that
 * captures emails. The real signing page, built with API_ORIGIN pointing at it and served on its own
 * origin with its strict CSP (serve.ts).
 *
 *   Ana (approver): signs in from the emailed link → Team → "Register a signing key" → the signing
 *   page opens in a new tab → in-app key → the key code. Checks: the key is stored as the code says,
 *   the console lists it, the alerts went out (and the page says so), the same link is refused the second time, a sign-in
 *   older than 15 minutes gets a fresh sign-in email instead of a link, the same key again is
 *   "already registered", and after sign-out an unused link is dead and no new one can be minted
 *   (not even with the old session cookie).
 *   Ben (approver), same browser profile: the in-app key is Ana's → "registered to someone else";
 *   then "another wallet": a pasted secret key is cleared, a signature of other text is refused on
 *   the page (nothing sent), the right SEP-53 signature registers; with a mailer that does not email,
 *   the page says no alert was emailed and asks him to tell his admins.
 *   Safe (admin), declared-hardware switch on: the box appears in red, is refused for an in-app key,
 *   and a pasted key registers as "declared hardware, NOT verified".
 *   Cy (owner), another browser profile: pastes his key, sees every code (new, declared in red) on
 *   Team and Vaults, plans a vault with Safe as cold backup, and the signing page's setup screen
 *   lists each signer's name, type and code ("this is the key on this device" in Ana's browser). A
 *   build answer that swaps Ben's key for another (as a hacked server would, with its own matching
 *   explanation) is stopped before anything is signed, and so is one for mainnet under a first screen
 *   that said testnet; the honest one's review screen lists the names, types and codes of the keys
 *   decoded from the transaction itself and the network it is signed for. A plan that lists the
 *   in-app key in Ana's browser as a Ledger is stopped there. Nothing is submitted.
 *   With the switch off again the same plan fails rule C5. The audit log has signing_key.registered.
 *
 *   npm run e2e:register -w @stellaros/signer        (SHOTS=dir to save screenshots)
 * Uses the pre-installed Chromium (PLAYWRIGHT_BROWSERS_PATH) or CHROMIUM_PATH. Not part of
 * `npm run check`, which has no browser. Freighter cannot run here (a browser extension); its result
 * handling is unit-tested, and the paste path stands in for an outside wallet (signed here with the
 * kernel's sep53Sign).
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Account, Keypair, Networks, Operation, TransactionBuilder, type Transaction } from '@stellar/stellar-sdk';
import { chromium, type Page } from 'playwright-core';
import { readChain, verifyChain } from '@stellaros/audit';
import { FakeChainAccess } from '@stellaros/chain-stellar';
import { explain, explanationHash, type ExplainContext } from '@stellaros/explainer';
import { createPgliteDb, migrate } from '@stellaros/db';
import { KEY_REGISTRATION_V2_TITLE, keyFingerprint, parseKeyRegistrationMessageV2, sep53Sign } from '@stellaros/kernel';
import { buildApp } from '../../api/src/app.js';
import { AuthService, type Mailer } from '../../api/src/auth.js';
import { KeyRegistrationService } from '../../api/src/key-registration.js';
import { KernelService } from '../../api/src/service.js';
import { VaultSetupService } from '../../api/src/vault-setup.js';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const SHOTS = process.env.SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

function check(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(`CHECK FAILED: ${what}`);
}
const step = (s: string) => console.log(`- ${s}`);

/** A free local port (asked of the OS, then released). */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

/**
 * Captures every email instead of sending it. It stands in for a mailer that really sends email
 * (`emails` true), except while the run switches it off to see what the signing page says on a server
 * that only logs (ALLOW_LOG_MAILER=1).
 */
class CapturingMailer implements Mailer {
  emails = true;
  readonly links: { to: string; link: string }[] = [];
  readonly notices: { to: string; subject: string; text: string }[] = [];
  async sendLoginLink(to: string, link: string) {
    this.links.push({ to, link });
  }
  async sendNotice(to: string, subject: string, text: string) {
    this.notices.push({ to, subject, text });
  }
}

const API_PORT = await freePort();
const SIGNER_PORT = await freePort();
const CONSOLE = `http://127.0.0.1:${API_PORT}`;
const SIGNER = `http://127.0.0.1:${SIGNER_PORT}`;

// Build the console and the signing page (pointed at this API), as `npm run build` does.
for (const [dir, env] of [
  [here('../../console'), {}],
  [here('..'), { API_ORIGIN: CONSOLE }],
] as const) {
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'build.ts'], { cwd: dir, env: { ...process.env, ...env }, stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`build failed in ${dir}`);
}

// The API, production wiring. A clock that can jump ahead tests the 15-minute fresh sign-in rule.
let skewMs = 0;
const now = () => new Date(Date.now() + skewMs);
const dataDir = mkdtempSync(join(tmpdir(), 'register-e2e-'));
const db = await createPgliteDb(dataDir);
await migrate(db);
const chain = new FakeChainAccess('testnet');
const mailer = new CapturingMailer();
const kernel = new KernelService({ db, chain, now });
const auth = new AuthService(db, mailer, { consoleOrigin: CONSOLE, now, log: () => undefined });
const keyRegistration = new KeyRegistrationService(db, kernel, mailer, { now });
const org = await kernel.bootstrapOrg({
  name: 'Acme',
  members: [
    { displayName: 'Ana', role: 'approver', email: 'ana@acme.test' },
    { displayName: 'Ben', role: 'approver', email: 'ben@acme.test' },
    { displayName: 'Cy', role: 'owner', email: 'cy@acme.test' },
    { displayName: 'Safe', role: 'admin', email: 'safe@acme.test' },
  ],
});
/** Stands in for restarting the API with PILOT_ALLOW_DECLARED_HARDWARE changed (everything reads it per request). */
const declaredHardware = (on: boolean) => ((kernel as { allowDeclaredHardware: boolean }).allowDeclaredHardware = on);
declaredHardware(false);
// Outside-wallet keys (Ben, Safe, Cy), signed here as their wallet would.
const wallets = { ben: Keypair.random(), safe: Keypair.random(), cy: Keypair.random() };
const pid = (name: string) => org.members.find((m) => m.displayName === name)!.personId;
const app = buildApp(kernel, {
  devAuth: false,
  auth,
  consoleOrigin: CONSOLE,
  cookieSecure: false, // plain http on 127.0.0.1
  consoleDir: here('../../console/dist'),
  signerOrigin: SIGNER,
  corsOrigins: [SIGNER],
  // Funding the temporary account is Friendbot's job on testnet; here the fake chain just has it.
  vaultSetup: new VaultSetupService(db, chain, kernel, {
    now,
    fund: async (pub) => chain.addAccount({ address: pub, sequence: 900n, balanceStroops: 100_000_000_000n, masterWeight: 1, thresholds: { low: 0, medium: 0, high: 0 }, signers: [] }),
  }),
  keyRegistration,
});
await app.listen({ host: '127.0.0.1', port: API_PORT });

// The signing page on its own origin, with serve.ts's CSP (connect-src: this API only).
const signerServer = spawn(process.execPath, ['--import', 'tsx', 'serve.ts'], { cwd: here('..'), env: { ...process.env, PORT: String(SIGNER_PORT), API_ORIGIN: CONSOLE }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise<void>((resolve) => signerServer.stdout!.on('data', (d: Buffer) => d.toString().includes('signing origin on') && resolve()));
console.log(`console + API on ${CONSOLE}, signing page on ${SIGNER}`);

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
const errors: string[] = [];
let failed = false;
try {
  /** Every page's script errors and CSP refusals. Error answers the run asks for on purpose (401, 403, 409) are expected. */
  const watch = (p: Page, who: string) => {
    p.on('pageerror', (e) => errors.push(`${who}: ${e.message}`));
    p.on('console', (m) => m.type() === 'error' && !m.text().startsWith('Failed to load resource') && errors.push(`${who}: ${m.text()}`));
  };
  const shot = async (p: Page, name: string) => SHOTS && (await p.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true }));

  /** The newest sign-in link emailed to `email` after `before` links had been sent. */
  const linkFor = async (email: string, before: number) => {
    for (let i = 0; i < 100; i++) {
      await auth.settled();
      const hit = mailer.links.slice(before).findLast((l) => l.to === email);
      if (hit) return hit.link;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`no sign-in link was emailed to ${email}`);
  };
  /** Sign in through the console's form and the emailed link. */
  const signIn = async (page: Page, email: string, name: string, role: string) => {
    const before = mailer.links.length;
    await page.goto(`${CONSOLE}/`);
    await page.locator('#email').fill(email);
    await page.getByRole('button', { name: 'Email me a sign-in link' }).click();
    await page.getByText('If that address belongs to a member').waitFor();
    await page.goto(await linkFor(email, before));
    await page.getByText(`${name} · ${role}`).waitFor();
  };
  /** Press "Register a signing key": the link the API minted, and the signing page's new tab. */
  const pressRegister = async (page: Page) => {
    const [popup, minted] = await Promise.all([
      page.context().waitForEvent('page'),
      page.waitForResponse((r) => r.url().endsWith('/key-registration/ticket') && r.request().method() === 'POST'),
      page.getByRole('button', { name: 'Register a signing key' }).click(),
    ]);
    check(minted.status() === 201, `link minted (got ${minted.status()})`);
    watch(popup, 'signer');
    await popup.waitForLoadState();
    return { popup, link: ((await minted.json()) as { ticket: string }).ticket };
  };
  const ticketsOf = async (person: string) => (await db.query<{ n: string }>('SELECT count(*)::text AS n FROM key_registration_tickets WHERE person_id = $1', [person])).rows[0]!.n;
  const keyRow = async (publicKey: string) =>
    (await db.query<{ person_id: string; device_class: string; declared_hardware: boolean; registered_via: string }>('SELECT person_id, device_class, declared_hardware, registered_via FROM signing_keys WHERE public_key = $1', [publicKey])).rows[0];
  /**
   * "Another wallet": enter the public address, read the exact message the page built, sign it with
   * the kernel's SEP-53 signer (as the wallet would), paste the signature, register.
   */
  const pasteRegister = async (sp: Page, kp: Keypair, device: 'external_wallet' | 'hardware_other') => {
    await sp.getByRole('button', { name: 'Use another wallet (paste a signature)' }).click();
    await sp.locator('#paste-key').fill(kp.publicKey());
    const message = await sp.locator('#paste-message').inputValue();
    const fields = parseKeyRegistrationMessageV2(message);
    check(fields.key === kp.publicKey() && fields.device === device && message.split('\n')[0] === KEY_REGISTRATION_V2_TITLE && !message.includes('@'), `the page built the v2 message for ${device}`);
    await sp.locator('#paste-signature').fill(sep53Sign(kp, message));
    await sp.getByRole('button', { name: 'Check the signature and register' }).click();
    await sp.getByRole('heading', { name: 'Key registered' }).waitFor();
    check((await sp.locator('#key-code').textContent())!.trim() === keyFingerprint(kp.publicKey()), 'the code shown is the pasted key\'s');
  };
  /** The colour of the first match, to check that declared hardware really shows in red. */
  const isRed = async (p: Page, text: string | RegExp) => (await p.getByText(text).first().evaluate((el) => getComputedStyle(el).color)) === 'rgb(180, 35, 24)';

  // ---------------------------------------------------------------------------------------------
  const anaCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const ana = await anaCtx.newPage();
  watch(ana, 'console(Ana)');

  step('Ana signs in from the emailed link and opens Team');
  await signIn(ana, 'ana@acme.test', 'Ana', 'approver');
  await ana.getByRole('link', { name: 'Team' }).click();
  await ana.getByRole('heading', { name: 'Your signing keys' }).waitFor();
  await ana.getByText('You have no signing key yet.').waitFor();

  step('Register a signing key → the signing page shows whose key it is');
  const first = await pressRegister(ana);
  const sp = first.popup;
  await sp.getByText('You are registering a signing key for Ana (ana@acme.test) in Acme.').waitFor();
  check(sp.url() === `${SIGNER}/`, `the link is cleared from the address bar (url: ${sp.url()})`);
  check((await sp.locator('dt', { hasText: 'Network' }).locator('xpath=following-sibling::dd[1]').textContent()) === 'testnet', 'network shown');
  check(!(await sp.getByText('Declared hardware').count()), 'no declared-hardware box while the switch is off');
  await shot(sp, '01-signer-identity');

  step('In-app key: created on this device, signed, checked here, registered → the key code');
  await sp.getByRole('button', { name: 'Create an in-app key on this browser' }).click();
  await sp.getByRole('heading', { name: 'Key registered' }).waitFor();
  const code = (await sp.locator('#key-code').textContent())!.trim();
  await sp.getByText('Read this code to your admin when they phone you, and tell them what kind of key it is. They should check both before creating a vault.').waitFor();
  await sp.getByText(/^An email alert about this new key is being sent to you and to your organisations' owners and admins\./).waitFor();
  check(!(await sp.getByText('This server does not send email alerts yet').count()), 'no "no email" note when alerts are emailed');
  const persistNote = await sp.getByText(/may delete the key if site data is cleared/).count();
  console.log(`  key code ${code}; storage persistence ${persistNote ? 'declined (warning shown)' : 'granted'}`);
  await shot(sp, '02-signer-code');
  const rows = (
    await db.query<{ public_key: string; device_class: string; declared_hardware: boolean; registered_via: string; message: string }>(
      'SELECT public_key, device_class, declared_hardware, registered_via, message FROM signing_keys WHERE person_id = $1',
      [pid('Ana')],
    )
  ).rows;
  check(rows.length === 1, `one key stored for Ana (got ${rows.length})`);
  const key = rows[0]!;
  check(keyFingerprint(key.public_key) === code, `the code shown (${code}) is the stored key's (${keyFingerprint(key.public_key)})`);
  check(key.device_class === 'in_app' && !key.declared_hardware && key.registered_via === 'registration_link', `stored as in_app via a registration link (${key.device_class}, ${key.registered_via})`);
  check(key.message.split('\n')[0] === KEY_REGISTRATION_V2_TITLE && key.message.includes(`\ndevice:in_app\n`), 'the stored message is the v2 text with device in_app');

  step('Alerts went to Ana and the owner and admin (not to Ben, an approver)');
  await keyRegistration.settled();
  const alerted = mailer.notices.map((n) => n.to).sort();
  check(JSON.stringify(alerted) === JSON.stringify(['ana@acme.test', 'cy@acme.test', 'safe@acme.test']), `alert recipients: ${alerted.join(', ')}`);
  const alertsAfterAna = mailer.notices.length;
  check(mailer.notices.every((n) => n.text.includes(`Key code: ${code}`) && n.text.includes('Key type: in-app key')), 'alerts carry the key code and type');

  step('The console lists the key (code, type, new)');
  await ana.bringToFront();
  await ana.getByRole('button', { name: 'Refresh' }).click();
  const mine = ana.locator('.panel', { has: ana.getByRole('heading', { name: 'Your signing keys' }) });
  await mine.getByRole('cell', { name: code }).waitFor();
  // The key's type, in its table cell (the panel's text also names the key types).
  await mine.getByRole('cell', { name: 'in-app key', exact: true }).waitFor();
  await mine.getByText('new', { exact: true }).waitFor();
  await shot(ana, '03-console-my-keys');

  step('The same link again is refused (used)');
  const again = await anaCtx.newPage();
  watch(again, 'signer(again)');
  await again.goto(`${SIGNER}/#register=${encodeURIComponent(first.link)}`);
  await again.getByText(/This registration link was already used, has expired/).waitFor();
  check(!(await again.getByRole('button', { name: /in-app key/ }).count()), 'no key choice on a used link');
  await again.close();
  await sp.close();

  step('A sign-in older than 15 minutes: no link; a fresh sign-in email instead');
  skewMs = 16 * 60_000;
  const linksBefore = mailer.links.length;
  const ticketsBefore = await ticketsOf(pid('Ana'));
  await ana.getByRole('button', { name: 'Register a signing key' }).click();
  await ana.getByText('For your security, adding a key needs a fresh sign-in. We emailed you a new sign-in link: open it, then come back here and press the button again.').waitFor();
  const fresh = await linkFor('ana@acme.test', linksBefore);
  check((await ticketsOf(pid('Ana'))) === ticketsBefore, 'no registration link was minted without step-up');
  await shot(ana, '04-console-step-up');

  step('Fresh sign-in → Register again → the same in-app key: "already registered"');
  await ana.goto(fresh);
  await ana.getByText('Ana · approver').waitFor();
  await ana.getByRole('link', { name: 'Team' }).click();
  const second = await pressRegister(ana);
  await second.popup.getByText('this is the key on this device').waitFor(); // listed among her existing keys
  await second.popup.getByRole('button', { name: "Use this browser's in-app key" }).click();
  await second.popup.getByRole('heading', { name: 'Already registered' }).waitFor();
  check((await second.popup.locator('#key-code').textContent())!.trim() === code, 'same key code');
  check(!(await second.popup.getByText(/email alert/i).count()), 'no alert sentence for an already registered key');
  await keyRegistration.settled();
  check(mailer.notices.length === alertsAfterAna, `no new alerts for an already registered key (${mailer.notices.length})`);
  await second.popup.close();

  step('Sign out: an unused link dies, and no new link can be minted, even with the old cookie');
  const third = await pressRegister(ana);
  await third.popup.getByText('You are registering a signing key for Ana').waitFor();
  await third.popup.close();
  const oldCookie = (await anaCtx.cookies(CONSOLE)).find((c) => c.name === 'sos_session')!.value;
  await ana.getByRole('button', { name: 'Sign out' }).click();
  await ana.getByRole('heading', { name: 'Sign in' }).waitFor();
  const dead = await anaCtx.newPage();
  watch(dead, 'signer(after sign-out)');
  await dead.goto(`${SIGNER}/#register=${encodeURIComponent(third.link)}`);
  await dead.getByText(/you signed out of the console/).waitFor();
  await dead.close();
  const fromPage = await ana.evaluate(async (orgId) => {
    const r = await fetch(`/v1/orgs/${orgId}/key-registration/ticket`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    return { status: r.status, code: ((await r.json()) as { error?: { code: string } }).error?.code };
  }, org.orgId);
  check(fromPage.status === 401 && fromPage.code === 'UNAUTHENTICATED', `minting from the signed-out console: ${JSON.stringify(fromPage)}`);
  const withOld = await fetch(`${CONSOLE}/v1/orgs/${org.orgId}/key-registration/ticket`, { method: 'POST', headers: { 'content-type': 'application/json', origin: CONSOLE, cookie: `sos_session=${encodeURIComponent(oldCookie)}` }, body: '{}' });
  check(withOld.status === 401, `minting with the old session cookie: HTTP ${withOld.status}`);

  step('Ben in the same browser profile: the in-app key is Ana\'s → "registered to someone else"');
  await signIn(ana, 'ben@acme.test', 'Ben', 'approver');
  await ana.getByRole('link', { name: 'Team' }).click();
  const ben = await pressRegister(ana);
  await ben.popup.getByText('You are registering a signing key for Ben (ben@acme.test) in Acme.').waitFor();
  await ben.popup.getByRole('button', { name: "Use this browser's in-app key" }).click();
  await ben.popup.getByText('This key is registered to someone else. Use a separate browser profile for each person.').waitFor();
  await shot(ben.popup, '05-signer-key-taken');
  const benKeys = (await db.query('SELECT 1 FROM signing_keys WHERE person_id = $1', [pid('Ben')])).rows.length;
  const benLink = (await db.query<{ used_at: string | null }>('SELECT used_at FROM key_registration_tickets WHERE person_id = $1', [pid('Ben')])).rows[0]!;
  check(benKeys === 0 && benLink.used_at === null, 'nothing stored for Ben, and his link stays unused');

  step('Ben uses another wallet: a pasted secret key is cleared; a signature of other text is refused on the page');
  const bp = ben.popup;
  let posts = 0;
  bp.on('request', (r) => r.method() === 'POST' && r.url().endsWith('/v1/key-registration') && posts++);
  await bp.getByRole('button', { name: 'Use another wallet (paste a signature)' }).click();
  await bp.locator('#paste-key').fill(wallets.ben.secret());
  await bp.getByText('That is a SECRET key. Never paste it anywhere.').waitFor();
  check((await bp.locator('#paste-key').inputValue()) === '', 'the secret key is cleared from the page');
  await bp.locator('#paste-key').fill(wallets.ben.publicKey());
  const benMessage = await bp.locator('#paste-message').inputValue();
  await bp.locator('#paste-signature').fill(sep53Sign(wallets.ben, benMessage.replace('device:external_wallet', 'device:hardware_other')));
  await bp.getByRole('button', { name: 'Check the signature and register' }).click();
  await bp.getByText(/The signature does not match the registration message on this page, so nothing was sent/).waitFor();
  check(posts === 0 && !(await keyRow(wallets.ben.publicKey())), 'nothing was sent, nothing stored');
  await bp.locator('#paste-signature').fill('');

  step('Ben pastes the right SEP-53 signature → registered as a wallet key; this server "does not email", and the page says so');
  mailer.emails = false; // as with the log mailer (ALLOW_LOG_MAILER=1): POST /v1/key-registration answers alertsEmailed: false
  await pasteRegister(bp, wallets.ben, 'external_wallet');
  mailer.emails = true;
  await bp.getByText('Type: Freighter or other wallet').waitFor();
  await bp.getByText("This server does not send email alerts yet, so nobody was emailed about this new key. Tell your organisations' owners and admins yourself that you registered it.").waitFor();
  check(!(await bp.getByText(/is being sent/).count()), 'no "being sent" claim when the server does not email');
  const benRow = await keyRow(wallets.ben.publicKey());
  check(benRow?.person_id === pid('Ben') && benRow.device_class === 'external_wallet' && !benRow.declared_hardware, `Ben's key stored as external_wallet (${JSON.stringify(benRow)})`);
  await bp.close();

  step('Declared hardware switched on: Safe sees the red box; refused for an in-app key; a pasted key registers as declared');
  declaredHardware(true);
  await ana.getByRole('button', { name: 'Sign out' }).click();
  // Sign out reloads the page once the logout answers; navigating before that races the reload.
  await ana.getByRole('heading', { name: 'Sign in' }).waitFor();
  await signIn(ana, 'safe@acme.test', 'Safe', 'admin');
  await ana.getByRole('link', { name: 'Team' }).click();
  const safe = await pressRegister(ana);
  const fp = safe.popup;
  await fp.getByText('Declared hardware (not verified): this wallet key is on a hardware device.').waitFor();
  check(await isRed(fp, /on your word alone: nobody checks it/), 'the declared-hardware explanation is red');
  await fp.locator('#declared').check();
  await fp.getByRole('button', { name: "Use this browser's in-app key" }).click();
  await fp.getByText('An in-app key is never a hardware key.').waitFor();
  await pasteRegister(fp, wallets.safe, 'hardware_other');
  await fp.getByText('declared hardware, NOT verified').waitFor();
  check(await isRed(fp, 'declared hardware, NOT verified'), 'declared hardware is red on the signing page');
  await shot(fp, '06-signer-declared');
  const safeRow = await keyRow(wallets.safe.publicKey());
  check(safeRow?.person_id === pid('Safe') && safeRow.device_class === 'hardware_other' && safeRow.declared_hardware, `Safe's key stored as declared hardware_other (${JSON.stringify(safeRow)})`);
  await keyRegistration.settled();
  check(mailer.notices.some((n) => n.to === 'cy@acme.test' && n.text.includes('Key type: declared hardware, NOT verified')), 'the owner was alerted that the hardware is only declared');
  await fp.close();

  // ---------------------------------------------------------------------------------------------
  step('Cy (owner, another browser profile) sees the key and the audit record');
  const cyCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const cy = await cyCtx.newPage();
  watch(cy, 'console(Cy)');
  await signIn(cy, 'cy@acme.test', 'Cy', 'owner');
  await cy.getByRole('link', { name: 'Team' }).click();
  const cyReg = await pressRegister(cy);
  await pasteRegister(cyReg.popup, wallets.cy, 'external_wallet');
  await cyReg.popup.close();
  await cy.getByRole('button', { name: 'Refresh' }).click();
  const anaRow = cy.locator('tr', { hasText: 'ana@acme.test' });
  await anaRow.getByText(code).waitFor();
  await anaRow.getByText('in-app key').waitFor();
  await anaRow.getByText('new', { exact: true }).waitFor();
  const safeTeamRow = cy.locator('tr', { hasText: 'safe@acme.test' });
  await safeTeamRow.getByText(keyFingerprint(wallets.safe.publicKey())).waitFor();
  check(await isRed(cy, 'declared hardware, NOT verified'), 'declared hardware is red on Team');
  await shot(cy, '07-console-team');

  step('Cy plans a vault (Safe as cold backup); the setup page lists names, types and codes');
  await cy.getByRole('link', { name: 'Vaults' }).click();
  const vaultRow = cy.locator('tr', { hasText: 'Ana' });
  await vaultRow.getByText(code).waitFor();
  await vaultRow.getByText('new', { exact: true }).waitFor();
  await cy.getByText('Before you create the vault, phone each signer and compare the key code').waitFor();
  await cy.locator('tr', { hasText: 'Safe' }).getByText('declared hardware, NOT verified').waitFor();
  await cy.locator('tr', { hasText: 'Safe' }).locator('select').selectOption('cold_backup');
  await cy.getByRole('button', { name: 'Preview signing rules' }).click();
  await cy.getByText('These rules pass every safety check.').waitFor();
  await shot(cy, '08-console-create-vault');
  const [setupPage, setupMinted] = await Promise.all([
    cyCtx.waitForEvent('page'),
    cy.waitForResponse((r) => r.url().endsWith('/vaults/setup') && r.request().method() === 'POST'),
    cy.getByRole('button', { name: 'Create vault on the signing page' }).click(),
  ]);
  watch(setupPage, 'signer(setup)');
  await setupPage.getByRole('heading', { name: 'Create a vault' }).waitFor();
  const want = { Ana: [code, 'in-app key'], Ben: [keyFingerprint(wallets.ben.publicKey()), 'Freighter or other wallet'], Cy: [keyFingerprint(wallets.cy.publicKey()), 'Freighter or other wallet'], Safe: [keyFingerprint(wallets.safe.publicKey()), 'declared hardware, NOT verified'] };
  for (const [name, [c, type]] of Object.entries(want)) {
    const li = setupPage.locator('li', { hasText: `${name} (` });
    await li.getByText(`Key code ${c}`).waitFor();
    await li.getByText(type!).waitFor();
  }
  check(await isRed(setupPage, 'declared hardware, NOT verified'), 'declared hardware is red on the setup page');
  check(!(await setupPage.getByText('this is the key on this device').count()), "no signer key is on Cy's browser");
  await shot(setupPage, '09-signer-setup');
  const setupLink = ((await setupMinted.json()) as { ticket: string }).ticket;

  step('A hacked server weakens the thresholds in the plan (low, medium and high 1): the setup page stops before anything is created');
  const weakPage = await cyCtx.newPage();
  watch(weakPage, 'signer(setup, weakened plan)');
  await weakPage.route(`${CONSOLE}/v1/vault-setup`, async (route) => {
    const response = await route.fetch();
    const info = (await response.json()) as { plan: Record<string, unknown> };
    await route.fulfill({ response, json: { ...info, plan: { ...info.plan, thresholds: { low: 1, medium: 1, high: 1 } } } });
  });
  await weakPage.goto(`${SIGNER}/#setup=${encodeURIComponent(setupLink)}`);
  await weakPage.getByText(/^STOP: this vault plan is not safe to set up: the plan itself breaks a safety rule: .+, reaching the low threshold 1: one person could act alone\. Nothing was signed\.$/).waitFor();
  check(!(await weakPage.getByRole('button', { name: /Create the operating vault/ }).count()), 'no create button for the weakened plan');
  await weakPage.close();

  step('A hacked server swaps Ben\'s key in the setup transaction (with its own matching explanation): the page stops, nothing signed');
  const attacker = Keypair.random().publicKey();
  let submits = 0;
  setupPage.on('request', (r) => r.url().endsWith('/v1/vault-setup/submit') && submits++);
  await setupPage.route(`${CONSOLE}/v1/vault-setup/build`, async (route) => {
    const response = await route.fetch();
    const built = (await response.json()) as { txXdr: string; networkPassphrase: string; explainContext: ExplainContext };
    const honest = TransactionBuilder.fromXDR(built.txXdr, built.networkPassphrase) as Transaction;
    const b = new TransactionBuilder(new Account(honest.source, (BigInt(honest.sequence) - 1n).toString()), { fee: String(Number(honest.fee) / honest.operations.length), networkPassphrase: built.networkPassphrase });
    for (const op of honest.operations as unknown as { signer?: { ed25519PublicKey: string; weight: number }; masterWeight?: number; lowThreshold?: number; medThreshold?: number; highThreshold?: number }[])
      b.addOperation(
        op.signer
          ? Operation.setOptions({ signer: { ed25519PublicKey: op.signer.ed25519PublicKey === wallets.ben.publicKey() ? attacker : op.signer.ed25519PublicKey, weight: op.signer.weight } })
          : Operation.setOptions({ masterWeight: op.masterWeight!, lowThreshold: op.lowThreshold!, medThreshold: op.medThreshold!, highThreshold: op.highThreshold! }),
      );
    const swapped = b.setTimebounds(Number(honest.timeBounds!.minTime), Number(honest.timeBounds!.maxTime)).build();
    const explanation = explain({ xdr: swapped.toXDR(), network: 'testnet', context: built.explainContext });
    await route.fulfill({ response, json: { ...built, txXdr: swapped.toXDR(), txHash: Buffer.from(swapped.hash()).toString('hex'), explanation, explanationHash: explanationHash(explanation) } });
  });
  await setupPage.getByRole('button', { name: /Create the operating vault/ }).click();
  await setupPage.getByText(`STOP: the setup transaction failed the check on this device: it adds a key that is not in the plan (key code ${keyFingerprint(attacker)}). Nothing was signed.`).waitFor();
  check(!(await setupPage.getByRole('heading', { name: 'Review the setup transaction' }).count()), 'no review screen for the swapped transaction');
  await shot(setupPage, '10-signer-setup-swapped');
  await setupPage.unroute(`${CONSOLE}/v1/vault-setup/build`);

  step('A hacked server answers the build for mainnet (its own matching hash and explanation) under a first screen that said testnet: the page stops, nothing signed');
  await setupPage.route(`${CONSOLE}/v1/vault-setup/build`, async (route) => {
    const response = await route.fetch();
    const built = (await response.json()) as { txXdr: string; explainContext: ExplainContext };
    const onMainnet = TransactionBuilder.fromXDR(built.txXdr, Networks.PUBLIC) as Transaction;
    const explanation = explain({ xdr: built.txXdr, network: 'mainnet', context: built.explainContext });
    await route.fulfill({ response, json: { ...built, network: 'mainnet', networkPassphrase: Networks.PUBLIC, txHash: Buffer.from(onMainnet.hash()).toString('hex'), explanation, explanationHash: explanationHash(explanation) } });
  });
  await setupPage.getByRole('button', { name: /Create the operating vault/ }).click();
  await setupPage.getByText('STOP: the setup transaction is for mainnet, not testnet as shown on the first screen. Nothing was signed.').waitFor();
  check(!(await setupPage.getByRole('heading', { name: 'Review the setup transaction' }).count()), 'no review screen for the mainnet transaction');
  await setupPage.unroute(`${CONSOLE}/v1/vault-setup/build`);

  step('The honest setup transaction: the review screen lists the keys decoded from it, with names, types and codes');
  await setupPage.getByRole('button', { name: /Create the operating vault/ }).click(); // a new temporary key, an honest build
  await setupPage.getByRole('heading', { name: 'Review the setup transaction' }).waitFor();
  await setupPage.getByText('Setup transaction checked on this device: it matches the plan and keeps its rules.').waitFor();
  for (const [name, [c, type]] of Object.entries(want)) {
    const li = setupPage.locator('li', { hasText: `${name} (` });
    await li.getByText(`Key code ${c}`).waitFor();
    await li.getByText(type!).waitFor();
  }
  check(!(await setupPage.getByText(keyFingerprint(attacker)).count()), 'the swapped key is gone');
  await setupPage.getByText('Network it is signed for: testnet.').waitFor();
  await shot(setupPage, '11-signer-setup-review');
  check(submits === 0, `nothing was submitted (${submits})`);
  await setupPage.close();
  const inAnasBrowser = await anaCtx.newPage();
  watch(inAnasBrowser, 'signer(setup, Ana\'s browser)');
  await inAnasBrowser.goto(`${SIGNER}/#setup=${encodeURIComponent(setupLink)}`);
  await inAnasBrowser.locator('li', { hasText: 'Ana (' }).getByText('this is the key on this device').waitFor();
  check((await inAnasBrowser.getByText('this is the key on this device').count()) === 1, 'only Ana\'s line is marked in her browser');
  await inAnasBrowser.close();

  step("A hacked server lists the in-app key in Ana's browser as a Ledger: the setup page there stops");
  const lyingPage = await anaCtx.newPage();
  watch(lyingPage, "signer(setup, Ana's key listed as a Ledger)");
  await lyingPage.route(`${CONSOLE}/v1/vault-setup`, async (route) => {
    const response = await route.fetch();
    const info = (await response.json()) as { plan: { signers: { key: string; device?: string }[] } };
    await route.fulfill({ response, json: { ...info, plan: { ...info.plan, signers: info.plan.signers.map((x) => (x.key === key.public_key ? { ...x, device: 'ledger' } : x)) } } });
  });
  await lyingPage.goto(`${SIGNER}/#setup=${encodeURIComponent(setupLink)}`);
  await lyingPage.getByText(`STOP: this vault plan is not safe to set up: the plan lists the key on this device (key code ${code}) as Ledger, but it is an in-app key. Nothing was signed.`).waitFor();
  check(!(await lyingPage.getByRole('button', { name: /Create the operating vault/ }).count()), 'no create button when the in-app key is listed as a Ledger');
  await lyingPage.close();

  step('Switch off again: the same plan fails rule C5, and says so');
  declaredHardware(false);
  await cy.getByRole('button', { name: 'Preview signing rules' }).click();
  await cy.getByText(/C5: the cold-backup key must be a hardware key/).waitFor();

  step('The audit log has every registration, and the chain verifies');
  await cy.getByRole('link', { name: 'Audit' }).click();
  await cy.getByRole('cell', { name: 'signing_key.registered' }).first().waitFor();
  await cy.getByText(/Hash chain verified/).waitFor();
  const chainRecords = await readChain(db, org.orgId);
  const registered = chainRecords.filter((r) => r.eventType === 'signing_key.registered').map((r) => r.payload as { publicKey: string; declared: boolean; declaredNote?: string });
  check(
    JSON.stringify(registered.map((r) => r.publicKey).sort()) === JSON.stringify([key.public_key, wallets.ben.publicKey(), wallets.safe.publicKey(), wallets.cy.publicKey()].sort()),
    `one signing_key.registered record per new key (${registered.length})`,
  );
  check(registered.find((r) => r.publicKey === wallets.safe.publicKey())?.declaredNote === 'hardware declared by the person, NOT verified', 'the declared key\'s audit record says so in words');
  check(verifyChain(chainRecords).ok, 'the audit chain verifies');
  await cyCtx.close();
  await anaCtx.close();

  if (errors.length) throw new Error(`page errors:\n${errors.join('\n')}`);
  console.log('register e2e: PASS');
} catch (e) {
  failed = true;
  console.error(`register e2e: FAIL\n${(e as Error).stack ?? e}`);
  if (errors.length) console.error(`page errors:\n${errors.join('\n')}`);
} finally {
  await browser.close();
  signerServer.kill();
  await app.close();
  await db.close();
  rmSync(dataDir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
