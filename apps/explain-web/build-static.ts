/**
 * Static, fully client-side build of the Explainer for hosting on Vercel (or any static host).
 *   npm run build:static -w @stellaros/explain-web   → apps/explain-web/static-dist/
 */
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import {
  Account,
  Address,
  Asset,
  Keypair,
  Memo,
  Networks,
  Operation,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk';
import { PRICE_SERVERS, TX_SERVERS } from '@stellaros/lookup';

const OUT = 'static-dist';
mkdirSync(OUT, { recursive: true });

await build({
  entryPoints: ['src/client.ts'],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  legalComments: 'none',
  inject: ['src/buffer-shim.ts'],
  define: { global: 'globalThis', 'process.env.NODE_ENV': '"production"' },
  outfile: `${OUT}/app.js`,
  logLevel: 'warning',
});
const js = readFileSync(`${OUT}/app.js`);
const sri = `sha384-${createHash('sha384').update(js).digest('base64')}`;

// A deterministic example: a testnet USDC payment from a 2-signer setup, valid until 2030.
const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const example = new TransactionBuilder(new Account(kp(1).publicKey(), '1000'), { fee: '1000', networkPassphrase: Networks.TESTNET, memo: Memo.text('INV-2026-0042') })
  .addOperation(Operation.payment({ destination: kp(8).publicKey(), asset: new Asset('USDC', kp(4).publicKey()), amount: '2500' }))
  .setTimebounds(0, 1_893_456_000) // 2030-01-01
  .build()
  .toXDR();

// A deterministic Trustless Work example: 500 USDC deposited into a single-release (v2) escrow.
// Its footprint names the funder's USDC trustline, as a simulated transaction's would, so the
// page can name the token without any network access.
const usdc = new Asset('USDC', kp(4).publicKey());
const usdcSac = usdc.contractId(Networks.TESTNET);
const escrowId = StrKey.encodeContract(Buffer.alloc(32, 0xe1));
const funder = kp(21).publicKey();
const amount = 5_000_000_000n;
const sv = {
  addr: (s: string) => new Address(s).toScVal(),
  u32: (n: number) => xdr.ScVal.scvU32(n),
  i128: (n: bigint) => nativeToScVal(n, { type: 'i128' }),
  str: (s: string) => xdr.ScVal.scvString(s),
  bool: (b: boolean) => xdr.ScVal.scvBool(b),
  vec: (items: xdr.ScVal[]) => xdr.ScVal.scvVec(items),
  struct: (fields: Record<string, xdr.ScVal>) =>
    xdr.ScVal.scvMap(Object.keys(fields).sort().map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: fields[k] as xdr.ScVal }))),
};
const one = (n: number) => sv.vec([sv.addr(kp(n).publicKey())]);
const milestone = (d: string) =>
  sv.struct({ description: sv.str(d), status: sv.str('pending'), evidence: sv.str(''), approvals: sv.struct({ target: sv.u32(1), approval_count: sv.u32(0), approved_by: sv.vec([]) }) });
const terms = sv.struct({
  engagement_id: sv.str('LOGO-2026-17'),
  title: sv.str('Logo design'),
  roles: sv.struct({ approvers: one(22), service_providers: one(23), platform: sv.addr(kp(24).publicKey()), release_signers: one(25), dispute_resolvers: one(26), receiver: sv.addr(kp(27).publicKey()), admin: sv.addr(kp(28).publicKey()), observers: sv.vec([]) }),
  description: sv.str('Three logo concepts and one revision'),
  amount: sv.i128(amount),
  platform_fee: sv.u32(150),
  milestones: sv.vec([milestone('Concepts'), milestone('Final files')]),
  dispute: sv.struct({ is_disputed: sv.bool(false), reason: sv.str(''), resolved: sv.bool(false) }),
  released: sv.bool(false),
  trustline: sv.struct({ address: sv.addr(usdcSac) }),
  receiver_memo: sv.u32(0),
});
const invoke = (contract: string, fn: string, args: xdr.ScVal[], subs: xdr.SorobanAuthorizedInvocation[] = []) =>
  new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args })),
    subInvocations: subs,
  });
const fundArgs = [sv.addr(funder), terms, sv.i128(amount)];
const escrowExample = new TransactionBuilder(new Account(funder, '2000'), { fee: '200000', networkPassphrase: Networks.TESTNET })
  .addOperation(
    Operation.invokeContractFunction({
      contract: escrowId,
      function: 'fund_escrow',
      args: fundArgs,
      auth: [
        new xdr.SorobanAuthorizationEntry({
          credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
          rootInvocation: invoke(escrowId, 'fund_escrow', fundArgs, [invoke(usdcSac, 'transfer', [sv.addr(funder), sv.addr(escrowId), sv.i128(amount)])]),
        }),
      ],
    }),
  )
  .setSorobanData(
    new SorobanDataBuilder()
      .setReadWrite([xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId: Keypair.fromPublicKey(funder).xdrAccountId(), asset: usdc.toTrustLineXDRObject() }))])
      .setResourceFee(100_000)
      .build(),
  )
  .setTimebounds(0, 1_893_456_000) // 2030-01-01
  .build()
  .toXDR();

// A deterministic mainnet example for the US dollar values: 2,500 USDC (Circle's) from an example
// account, never submitted (its sequence number does not exist on chain).
const mainnetExample = new TransactionBuilder(new Account(kp(1).publicKey(), '1000'), { fee: '1000', networkPassphrase: Networks.PUBLIC, memo: Memo.text('INV-2026-0042') })
  .addOperation(Operation.payment({ destination: kp(8).publicKey(), asset: new Asset('USDC', 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'), amount: '2500' }))
  .addOperation(Operation.payment({ destination: kp(9).publicKey(), asset: Asset.native(), amount: '150' }))
  .setTimebounds(0, 1_893_456_000) // 2030-01-01
  .build()
  .toXDR();

let html = readFileSync('public/index.html', 'utf8');
html = html
  .replace('<script src="/app.js" defer></script>', `<script src="/app.js" integrity="${sri}" crossorigin="anonymous" defer></script>`)
  .replace('Nothing is signed, submitted or stored. No wallet connection.', 'Decoded entirely in your browser. Nothing is signed or stored, and nothing is sent anywhere unless you paste a transaction hash or an account ID, follow the “recorded on testnet a few seconds ago” link, or ask for US dollar values or account checks.')
  .replace(
    '<p id="error" class="error" role="alert" hidden></p>',
    `<p class="hint" style="margin:10px 0 0">No transaction handy? Try an example: <a href="#" id="example" data-xdr="${example}">a USDC payment</a> or <a href="#" id="example-escrow" data-xdr="${escrowExample}">a deposit into a Trustless Work escrow</a> (example accounts on testnet), or <a href="#" id="example-mainnet" data-network="mainnet" data-xdr="${mainnetExample}">Circle USDC and XLM on mainnet</a>, to try the US dollar values (example accounts, never submitted).</p>\n    <p id="error" class="error" role="alert" hidden></p>`,
  );
if (!html.includes(sri) || !html.includes('id="example"') || !html.includes('id="example-escrow"') || !html.includes('id="example-mainnet"') || !html.includes('id="usd-panel"') || !html.includes('id="ledger-panel"') || !html.includes('unless you paste a transaction hash') || !html.includes('follow the “recorded on testnet a few seconds ago” link') || !html.includes('id="recent">Explain a transaction recorded on testnet a few seconds ago</a>') || !html.includes('id="accounts-panel"') || !html.includes('id="account-result"')) throw new Error('index.html template changed; update build-static.ts');
// Treasury Console's fonts, self-hosted (OFL, from @fontsource) so the page needs no outside font server.
const fontsCss = readFileSync('../demo-web/public/fonts.css', 'utf8');
const require = createRequire(import.meta.url);
mkdirSync(`${OUT}/fonts`, { recursive: true });
for (const m of fontsCss.matchAll(/fonts\/((sora|ibm-plex-sans|ibm-plex-mono)-latin-\d+-normal\.woff2)/g)) {
  copyFileSync(`${dirname(require.resolve(`@fontsource/${m[2]}/package.json`))}/files/${m[1]}`, `${OUT}/fonts/${m[1]}`);
}
// The site's headline serif (Newsreader, OFL), for the title, as on stellaros.org.
const serifCss = (['normal', 'italic'] as const)
  .map((style) => {
    const file = `newsreader-latin-400-${style}.woff2`;
    copyFileSync(`${dirname(require.resolve('@fontsource/newsreader/package.json'))}/files/${file}`, `${OUT}/fonts/${file}`);
    return `@font-face { font-family: 'Newsreader'; font-style: ${style}; font-weight: 400; font-display: swap; src: url('fonts/${file}') format('woff2'); }`;
  })
  .join('\n');
html = html.replace('</head>', `<style>\n${fontsCss}${serifCss}\n</style>\n</head>`);
writeFileSync(`${OUT}/index.html`, html);

const csp = `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src ${[...new Set([...PRICE_SERVERS, ...TX_SERVERS.mainnet, ...TX_SERVERS.testnet].map((u) => new URL(u).origin))].join(' ')}; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
writeFileSync(
  `${OUT}/vercel.json`,
  JSON.stringify(
    {
      cleanUrls: true,
      headers: [
        {
          source: '/(.*)',
          headers: [
            { key: 'Content-Security-Policy', value: csp },
            { key: 'X-Content-Type-Options', value: 'nosniff' },
            { key: 'Referrer-Policy', value: 'no-referrer' },
            { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), usb=(), hid=()' },
            { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
          ],
        },
      ],
    },
    null,
    2,
  ),
);
writeFileSync(`${OUT}/build.json`, JSON.stringify({ sri, sha256: createHash('sha256').update(js).digest('hex'), bytes: js.length }, null, 2));
console.log(`static explainer built in ${OUT}/ (${(js.length / 1024).toFixed(0)} KiB, ${sri})`);
