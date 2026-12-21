/**
 * The demo builds the real signing page from its template (build.ts) and replaces a few exact pieces of
 * it. The build stops if a replacement misses; this checks the same pieces on every `npm run check`,
 * without building, so a change to the signing page's template shows up here first.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const template = readFileSync(fileURLToPath(new URL('../../signer/public/index.html', import.meta.url)), 'utf8');
const count = (s: string) => template.split(s).length - 1;

describe('the signing page template the demo builds on', () => {
  it('has each piece the demo replaces exactly once, and no development sentence', () => {
    expect(count('<meta name="api-origin" content="{{API_ORIGIN}}">')).toBe(1);
    expect(count('</style>')).toBe(1);
    // The demo adds "Demo: your identity comes from the signing link." right after this sentence.
    expect(count('<p class="sub">Separate signing page. It re-decodes the transaction on your device before you sign.</p>')).toBe(1);
    expect(template.match(/<script src="\/app\.js"[^>]*><\/script>/g)).toHaveLength(1);
    expect(count('</head>')).toBe(1);
    expect(template).not.toContain('Development build');
  });

  it('has no inline style attribute (the production CSP allows only the <style> block, by hash)', () => {
    expect(template).not.toMatch(/\sstyle=/);
  });
});
