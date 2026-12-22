/**
 * A transaction memo is shown by the wallet before signing and is written for good on the public
 * ledger, so it must never carry the internal codename (decision Q1, ADR 023 D2). Scans every memo
 * literal in the code that builds transactions: the API (including the local demos), the spikes and
 * the browser demo.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const dirs = ['apps/api/src', 'spikes/src', 'apps/demo-web/src'];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

describe('memos', () => {
  it('no memo literal carries the codename', () => {
    const files = dirs.flatMap((d) => sources(join(root, d)));
    expect(files.length).toBeGreaterThan(5);
    const hits: string[] = [];
    let memos = 0;
    for (const file of files)
      for (const m of readFileSync(file, 'utf8').matchAll(/(?:memo\s*:\s*|Memo\.text\(\s*)(['"`])([^'"`]*)\1/g)) {
        memos++;
        if (/stellaros/i.test(m[2]!)) hits.push(`${file}: ${m[0]}`);
      }
    expect(memos).toBeGreaterThan(0); // the scan finds the memos it is meant to check
    expect(hits).toEqual([]);
  });

  it('the testnet demo memo fits in a text memo (28 bytes)', () => {
    const src = readFileSync(join(root, 'apps/api/src/demo-testnet.ts'), 'utf8');
    const memo = /memo:\s*'([^']*)'/.exec(src)?.[1];
    expect(memo).toBe('Treasury Console demo');
    expect(Buffer.byteLength(memo!, 'utf8')).toBeLessThanOrEqual(28);
  });
});
