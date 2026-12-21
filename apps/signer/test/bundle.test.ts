/**
 * The signing page bundles the kernel's browser-safe message module only (ADR 023): no `node:`
 * imports, nothing of the Node-only kernel (sep53.ts uses node:crypto), and no codename in what ships.
 * Bundled the same way as build.ts, in memory.
 */
import { describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

describe('signing page bundle', () => {
  it('pulls in @stellaros/kernel/messages only, with no node: imports and no codename', async () => {
    const out = await build({
      entryPoints: [here('../src/main.ts')],
      bundle: true,
      format: 'iife',
      platform: 'browser',
      target: ['es2022'],
      minify: true,
      write: false,
      metafile: true,
      legalComments: 'none',
      inject: [here('../src/buffer-shim.ts')],
      define: { global: 'globalThis', 'process.env.NODE_ENV': '"production"', __SIGNER_PRODUCTION__: 'false' },
      logLevel: 'silent',
    });
    const inputs = Object.keys(out.metafile.inputs);
    const kernel = inputs.filter((p) => p.includes('packages/kernel/'));
    expect(kernel).toEqual([expect.stringMatching(/packages\/kernel\/src\/messages\.ts$/)]);
    const nodeImports = Object.values(out.metafile.inputs).flatMap((i) => i.imports.filter((x) => x.path.startsWith('node:')).map((x) => x.path));
    expect(nodeImports).toEqual([]);
    const js = out.outputFiles[0]!.text;
    expect(js).toContain('Treasury Console signing-key registration v2');
    expect(js).not.toContain('StellarOS');
  }, 60_000);
});
