/**
 * Capture real product screens for the marketing site's showcase from the public demo build
 * (apps/demo-web/dist, simulated testnet data). Run after `npm run build -w @stellaros/demo-web`:
 *
 *   npm run capture -w @stellaros/site      → apps/site/public/img/screen-*.jpg
 *
 * The images show the actual Treasury Console and signing page; nothing is mocked up.
 */
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium, type Locator } from 'playwright-core';

const OUT = fileURLToPath(new URL('./public/img/', import.meta.url));
const DEMO = fileURLToPath(new URL('../demo-web/', import.meta.url));
const PORT = 8840;
mkdirSync(OUT, { recursive: true });

const server = spawn(process.execPath, ['--import', 'tsx', 'serve.ts'], { cwd: DEMO, env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise<void>((resolve) => server.stdout!.on('data', (d: Buffer) => d.toString().includes('demo on') && resolve()));

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2, colorScheme: 'dark' });
  const app = page.frameLocator('iframe[title="Treasury Console"]');
  const signer = page.frameLocator('iframe[title="Signing page"]');
  const device = page.locator('#device');
  const consolePane = page.locator('iframe[title="Treasury Console"]');
  const signerFrame = page.locator('iframe[title="Signing page"]');
  const shot = async (el: Locator, name: string) => {
    await page.waitForTimeout(400);
    await el.screenshot({ path: `${OUT}screen-${name}.jpg`, type: 'jpeg', quality: 84 });
    console.log(`captured screen-${name}.jpg`);
  };
  const become = (who: string) => page.getByRole('button', { name: `Switch to ${who}` }).click();

  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.getByText('You are:').waitFor({ timeout: 60_000 });
  await device.getByRole('button', { name: 'Create my signing key' }).click();
  await device.getByText('Signing key ready on this phone.').waitFor();

  await become('Cy');
  await app.getByRole('heading', { name: 'Create a new vault' }).waitFor();
  await app.locator('tr', { hasText: 'Safe' }).locator('select').selectOption('cold_backup');
  await app.getByRole('button', { name: 'Preview signing rules' }).click();
  await app.getByText('These rules pass every safety check.').waitFor();
  await app.getByText('These rules pass every safety check.').evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await app.locator('main').evaluate(() => window.scrollBy(0, -120));
  await shot(consolePane, 'vault-rules');
  await app.getByRole('button', { name: 'Create vault on the signing page' }).click();
  await signer.getByRole('button', { name: /Create the operating vault/ }).click();
  await signer.getByRole('heading', { name: 'Review the setup transaction' }).waitFor();
  await signer.getByRole('checkbox').check();
  await signer.getByRole('button', { name: 'Sign once and create the vault' }).click();
  await signer.getByText(/Vault created and verified/).waitFor();

  await page.getByRole('button', { name: 'Switch to Pam' }).waitFor();
  await become('Pam');
  const supplier = (await page.locator('[data-address]').getAttribute('data-address'))!;
  await app.locator('#d').fill(supplier);
  await app.locator('#a').fill('250');
  await app.locator('#m').fill('Invoice 1042');
  await app.getByRole('button', { name: 'Create proposal' }).click();
  await app.getByRole('heading', { name: 'What it does' }).waitFor();

  await become('Ana');
  await app.getByRole('heading', { name: 'What it does' }).waitFor();
  await shot(consolePane, 'payment');
  await app.getByRole('button', { name: 'Review and sign' }).click();
  await signer.getByText(/Verified on this device/).waitFor();
  await signer.locator('#confirm').check();
  await signer.locator('#status').evaluate(() => window.scrollTo(0, 0));
  await shot(signerFrame, 'signer');
  await signer.getByRole('button', { name: 'Approve and sign with my in-app key' }).click();
  await signer.getByText(/Your signature is accepted/).waitFor();

  await page.getByRole('button', { name: 'Switch to Ben' }).waitFor();
  await become('Ben');
  await app.getByRole('button', { name: 'Review and sign' }).click();
  await device.getByText('Verified on this device').waitFor();
  await device.getByRole('checkbox').check();
  await shot(device, 'hardware');
  await device.getByRole('button', { name: 'Approve on device' }).click();
  await device.getByText(/Enough approvals/).waitFor();

  await page.getByRole('button', { name: 'Switch to Cy' }).waitFor({ timeout: 15_000 });
  await become('Cy');
  await app.getByText(/Hash chain verified: \d+ records/).waitFor();
  await shot(consolePane, 'audit');
  await app.getByRole('link', { name: 'Inbox', exact: true }).click();
  await app.getByRole('heading', { name: 'Inbox' }).waitFor();
  await shot(consolePane, 'inbox');
} finally {
  await browser.close();
  server.kill();
}
