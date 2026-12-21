/**
 * Browser end-to-end run of the public demo: a headless Chromium clicks through the whole guided
 * story on the built site (dist/), then reloads to check the demo resumes where it was.
 *
 *   npm run e2e -w @stellaros/demo-web            (SHOTS=dir to save screenshots)
 *   E2E_BASE=http://127.0.0.1:8850/demo/ npx tsx e2e.ts   (the assembled website, already served)
 * Uses the pre-installed Chromium (PLAYWRIGHT_BROWSERS_PATH) or CHROMIUM_PATH. Not part of
 * `npm run check`, which has no browser.
 */
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Locator, type Page } from 'playwright-core';

const PORT = 8790 + Math.floor(Math.random() * 100);
const BASE = process.env.E2E_BASE ?? `http://127.0.0.1:${PORT}/`;
const SHOTS = process.env.SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const server = process.env.E2E_BASE ? null : spawn(process.execPath, ['--import', 'tsx', 'serve.ts'], { env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'inherit'] });
if (server) await new Promise<void>((resolve) => server.stdout!.on('data', (d: Buffer) => d.toString().includes('demo on') && resolve()));

const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
const errors: string[] = [];
let failed = false;
try {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`page: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && errors.push(`console: ${m.text()}`));
  const shot = async (name: string) => SHOTS && (await page.screenshot({ path: join(SHOTS, `${name}.png`) }));
  const step = (s: string) => console.log(`- ${s}`);
  const app = page.frameLocator('iframe[title="Treasury Console"]');
  const signer = page.frameLocator('iframe[title="Signing page"]');
  const device = page.locator('#device');
  const become = async (who: string) => {
    const btn = page.getByRole('button', { name: `Switch to ${who}` });
    await btn.click();
  };
  /** Wait (smooth scrolling included) until the element sits fully inside the viewport. A 1px
   * tolerance: scrolling to block 'start' can leave the top at a fraction of a pixel above 0. */
  const inView = async (l: Locator, what: string) => {
    let last = '';
    for (let i = 0; i < 40; i++) {
      const r = await l.evaluate((el) => { const b = el.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, height: innerHeight, scrollY }; });
      if (r.top >= -1 && r.bottom <= r.height + 1) return;
      last = `top ${r.top.toFixed(1)}, bottom ${r.bottom.toFixed(1)}, viewport ${r.height}, scrollY ${r.scrollY.toFixed(1)}`;
      await page.waitForTimeout(100);
    }
    throw new Error(`${what} is not in view (${last})`);
  };
  const announced = (text: string) => page.locator('.guide [role="status"]', { hasText: text }).waitFor({ state: 'attached' });
  const finale = page.locator('.finale');
  /** The end of the story offers a way on: the verifier, the How page, the contact address, the website. */
  const finaleLinks = async () => {
    for (const [name, href] of [['Open the verifier', 'verify.html'], ['See how it works', 'architecture.html'], ['Contact the team', 'mailto:jay@quorelia.org'], ['Back to the website', '../']] as const) {
      const link = finale.getByRole('link', { name });
      await link.waitFor();
      const got = (await link.getAttribute('href')) ?? '';
      if (got.split('?')[0] !== href) throw new Error(`finale link "${name}" goes to ${got}, expected ${href}`);
    }
  };

  await page.goto(BASE);
  await page.locator('button.person').first().waitFor({ timeout: 60_000 }); // the real app, not the boot skeleton
  await page.getByRole('heading', { name: 'The story' }).waitFor();
  if (await page.locator('button.jump:visible').count()) throw new Error('the narrow-screen jump buttons must be hidden at desktop width');
  await shot('01-start');
  await page.getByRole('button', { name: 'Hide the story' }).click();
  await page.getByRole('heading', { name: 'The story' }).waitFor({ state: 'detached' });

  step('Ana creates her phone key (WebCrypto, non-extractable)');
  await device.getByRole('button', { name: 'Create my signing key' }).click();
  await device.getByText('Signing key ready on this phone.').waitFor();
  await announced('Step 1 of 6 done. Next: Cy creates a shared vault.');

  step('Cy plans and creates the vault on the signing page');
  await become('Cy');
  await app.getByRole('heading', { name: 'Create a new vault' }).waitFor();
  await app.locator('tr', { hasText: 'Safe' }).locator('select').selectOption('cold_backup');
  await app.getByRole('button', { name: 'Preview signing rules' }).click();
  await app.getByText('These rules pass every safety check.').waitFor();
  await shot('02-plan');
  await app.getByRole('button', { name: 'Create vault on the signing page' }).click();
  await signer.getByRole('button', { name: /Create the operating vault/ }).click();
  await signer.getByRole('heading', { name: 'Review the setup transaction' }).waitFor();
  await signer.getByRole('checkbox').check();
  await shot('03-setup-review');
  await signer.getByRole('button', { name: 'Sign once and create the vault' }).click();
  await signer.getByText(/Vault created and verified/).waitFor();

  step('Pam proposes 250 XLM to the supplier');
  await page.getByRole('button', { name: 'Switch to Pam' }).waitFor();
  await become('Pam');
  const supplier = (await page.locator('[data-address]').getAttribute('data-address'))!;
  await app.locator('#d').fill(supplier);
  await app.locator('#a').fill('250');
  await app.locator('#m').fill('Invoice 1042');
  await app.getByRole('button', { name: 'Create proposal' }).click();
  await app.getByRole('heading', { name: 'What it does' }).waitFor();
  // The guide points at the explanation and quotes the start of the same hash the console shows.
  await page.getByText(/decoding the exact transaction bytes, not from Pam's form/).waitFor();
  const fingerprint = (await page.locator('[data-fingerprint]').textContent({ timeout: 10_000 })) ?? '';
  const consoleHash = (await app.locator('dt', { hasText: 'Explanation hash' }).locator('xpath=following-sibling::dd[1]').textContent()) ?? '';
  if (!/^[0-9a-f]{8}$/.test(fingerprint) || !consoleHash.startsWith(fingerprint)) throw new Error(`guide fingerprint "${fingerprint}" is not the start of the console's explanation hash "${consoleHash}"`);
  await shot('04-proposal');

  step('Ana reviews and signs on her phone (real signing page, in-app key)');
  await become('Ana');
  await app.getByRole('button', { name: 'Review and sign' }).click();
  await signer.getByText(/Verified on this device/).waitFor();
  await signer.locator('#confirm').check();
  await shot('05-phone-review');
  await signer.getByRole('button', { name: 'Approve and sign with my in-app key' }).click();
  await signer.getByText(/Your signature is accepted/).waitFor();
  if (await signer.getByText('Freighter').count()) throw new Error('the demo signer must not offer external wallets');
  await page.getByText(`Phone check: same fingerprint, ${fingerprint}`).waitFor();

  step('Ben co-signs on his simulated hardware key → confirmed');
  await page.getByRole('button', { name: 'Switch to Ben' }).waitFor();
  await become('Ben');
  await app.getByRole('button', { name: 'Review and sign' }).click();
  await device.getByText('Verified on this device').waitFor();
  await device.getByRole('checkbox').check();
  await device.getByRole('button', { name: 'Approve on device' }).click();
  await device.getByText(/Enough approvals/).waitFor();
  await shot('06-hardware');

  step('Cy checks the audit log');
  await page.getByRole('button', { name: 'Switch to Cy' }).waitFor({ timeout: 15_000 });
  await become('Cy');
  await app.getByText(/Hash chain verified: \d+ records/).waitFor();
  await page.getByRole('heading', { name: "That's the whole flow" }).waitFor();
  await finaleLinks();
  // The first time the story ends, keyboard focus moves to the finale.
  await page.waitForFunction(() => document.activeElement?.id === 'finale-title', null, { timeout: 5_000 });
  await shot('07-done');

  step('Cy downloads the audit export; the verifier recomputes it in the browser, then one changed record breaks it');
  const consoleBanner = (await app.getByText(/Hash chain verified: \d+ records/).textContent()) ?? '';
  const [download] = await Promise.all([page.waitForEvent('download'), finale.getByRole('button', { name: 'Download the audit export' }).click()]);
  if (!/^treasury-demo-audit-\d{4}-\d{2}-\d{2}\.json$/.test(download.suggestedFilename())) throw new Error(`unexpected export file name ${download.suggestedFilename()}`);
  const exportFile = await download.path();
  await finale.getByText(/^Download started: treasury-demo-audit-.+ \(\d+ records\)\./).waitFor();
  const verifier = await ctx.newPage();
  verifier.on('pageerror', (e) => errors.push(`verify page: ${e.message}`));
  verifier.on('console', (m) => m.type() === 'error' && errors.push(`verify console: ${m.text()}`));
  await verifier.goto(new URL('verify.html', BASE).href);
  await verifier.waitForLoadState('networkidle');
  const verifierRequests: string[] = [];
  verifier.on('request', (r) => verifierRequests.push(r.url()));
  await verifier.locator('#file').setInputFiles(exportFile);
  const intact = verifier.locator('#result .banner.ok', { hasText: /^Chain intact: \d+ records\./ });
  await intact.waitFor();
  const count = (/Chain intact: (\d+) records/.exec((await intact.textContent()) ?? '') ?? [])[1];
  const head = (await verifier.locator('[data-head]').textContent()) ?? '';
  // Same chain as the console's audit page: same record count, and its shortened head is this head.
  if (!/^[0-9a-f]{64}$/.test(head) || !consoleBanner.includes(`${count} records, head ${head.slice(0, 6)}…${head.slice(-6)}`))
    throw new Error(`verifier (${count} records, head ${head}) does not match the console ("${consoleBanner}")`);
  await verifier.getByRole('button', { name: 'Change one record' }).click();
  await verifier.locator('#result .banner.stop', { hasText: /^Chain broken at record \d+: record content does not match its hash/ }).waitFor();
  await verifier.getByRole('button', { name: 'Recompute every hash after it' }).click();
  await verifier.locator('#result .banner.ok', { hasText: 'Chain intact again' }).waitFor();
  if (((await verifier.locator('[data-head]').textContent()) ?? '') === head) throw new Error('a rewritten chain must not keep the original head');
  if (verifierRequests.length) throw new Error(`the verifier made network requests: ${verifierRequests.join(', ')}`);
  if (SHOTS) await verifier.screenshot({ path: join(SHOTS, '07c-verifier.png'), fullPage: true });
  // The How page links the verifier too.
  await verifier.goto(new URL('architecture.html', BASE).href);
  if ((await verifier.getByRole('link', { name: 'Check an audit export yourself' }).getAttribute('href')) !== 'verify.html') throw new Error('the How page must link the verifier');
  await verifier.close();

  step('reload: the demo resumes from this browser\'s storage');
  await page.reload();
  await page.getByRole('heading', { name: "That's the whole flow" }).waitFor({ timeout: 60_000 });
  await app.getByText(/Hash chain verified/).waitFor();

  step('phone width, end of the story: the finale and its links come into view');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => localStorage.removeItem('demo.endSeen')); // as if the story had just ended here
  await page.reload();
  await page.getByRole('heading', { name: "That's the whole flow" }).waitFor({ timeout: 60_000 });
  await finaleLinks();
  await inView(page.getByRole('heading', { name: "That's the whole flow" }), 'the finale heading at 390px');
  await page.waitForFunction(() => document.activeElement?.id === 'finale-title', null, { timeout: 5_000 });
  const endOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  if (endOverflow > 0) throw new Error(`horizontal scroll at phone width (finale): ${endOverflow}px`);
  await shot('07b-done-phone');
  await page.setViewportSize({ width: 1440, height: 1000 });

  step('start over: everything in this browser is deleted');
  await page.getByRole('button', { name: 'Start over' }).click();
  await page.getByRole('button', { name: 'Delete and restart' }).click();
  await device.getByRole('button', { name: 'Create my signing key' }).waitFor({ timeout: 60_000 });

  step('tablet width (guide above the panes): the story card is back and the jump buttons reach the first action');
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.getByRole('heading', { name: 'The story' }).waitFor(); // Start over cleared 'introSeen'
  await page.getByRole('button', { name: "Go to Ana's phone" }).click();
  await inView(device.getByRole('button', { name: 'Create my signing key' }), 'the phone\'s first action at 1100px');
  await device.getByRole('button', { name: 'Back to the guide' }).click();
  await inView(page.locator('#guide-title'), 'the guide at 1100px');

  step('phone width: no horizontal scroll');
  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  if (overflow > 0) throw new Error(`horizontal scroll at phone width: ${overflow}px`);
  await shot('08-phone-width');

  step('phone width: the story is back, and the guide jumps to the pane with the next action');
  await page.getByRole('heading', { name: 'The story' }).waitFor(); // Start over cleared 'introSeen'
  await page.getByRole('button', { name: "Go to Ana's phone" }).click();
  await inView(device.getByRole('button', { name: 'Create my signing key' }), 'the phone\'s first action after "Go to Ana\'s phone"');
  await device.getByRole('button', { name: 'Back to the guide' }).click();
  await inView(page.locator('#guide-title'), 'the guide after "Back to the guide"');

  const real = errors.filter((e) => !/favicon/.test(e));
  if (real.length) throw new Error(`browser errors:\n${real.join('\n')}`);
  console.log('demo e2e: PASS');
} catch (e) {
  failed = true;
  console.error('demo e2e: FAIL', e);
  if (errors.length) console.error(errors.join('\n'));
} finally {
  await browser.close();
  server?.kill();
}
process.exit(failed ? 1 : 0);
