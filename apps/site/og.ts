/**
 * Render the social-sharing images (1200x630) from the built site's heroes: public/og.png from the
 * English home page and public/og-es.png from the Spanish one.
 *   npx tsx build.ts && npx tsx og.ts && npx tsx build.ts
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const PORT = 8853;
const SHOTS = [['/', 'og.png'], ['/es/', 'og-es.png']] as const;
const server = spawn(process.execPath, ['--import', 'tsx', 'serve.ts'], { cwd: fileURLToPath(new URL('.', import.meta.url)), env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise<void>((resolve) => server.stdout!.on('data', () => resolve()));
const browser = await chromium.launch();
try {
  for (const [path, file] of SHOTS) {
    const out = fileURLToPath(new URL(`./public/${file}`, import.meta.url));
    const page = await browser.newPage({ viewport: { width: 1600, height: 840 }, deviceScaleFactor: 0.75, bypassCSP: true });
    await page.goto(`http://127.0.0.1:${PORT}${path}`);
    await page.addStyleTag({ content: '.nav-links,.nav-actions,.cta-row,.hero-proof,.motion-toggle{display:none!important} .wire-flow{animation:none!important} .hero{padding-block:88px 40px!important} .hero ~ *{visibility:hidden!important} .lede::before{display:none!important} .nav .brand{transform:scale(1.8);transform-origin:0 50%} .hero .dust{transition:none!important}' });
    // The hero's dust redraws for the hero's new size: wait until the canvas matches it.
    await page.waitForFunction(() => {
      const c = document.querySelector<HTMLCanvasElement>('canvas.dust');
      const r = c?.parentElement?.getBoundingClientRect();
      return !!c && !!r && c.classList.contains('drawn') && c.width === Math.round(r.width) && c.height === Math.round(r.height);
    }, null, { timeout: 15000 });
    await page.waitForTimeout(600);
    await page.screenshot({ path: out, clip: { x: 0, y: 0, width: 1600, height: 840 } });
    console.log(`wrote ${out}`);
    await page.close();
  }
} finally {
  await browser.close();
  server.kill();
}
