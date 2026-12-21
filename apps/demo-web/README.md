# Browser demo (ADR 021)

The whole team-treasury flow, simulated in the visitor's browser: create a multisig vault, propose a payment, read the plain-language explanation, approve on two devices, and verify the audit log. There is no server: nothing is sent anywhere, and no real network, money or keys are involved.

## How it works

| Piece | What runs |
| --- | --- |
| `src/worker.ts` | A web worker with PGlite (PostgreSQL in WebAssembly, stored in this browser's IndexedDB) and `FakeChainAccess` |
| `src/backend.ts` | The real `KernelService`, `VaultSetupService` and `AuthService` (signing tickets) behind the same routes as `apps/api` (`test/parity.test.ts` keeps them in step) |
| `console.html` | The real console (`apps/console`), with `src/frame-prelude.ts` injected so `fetch('/v1/…')` goes to the worker |
| `signer.html` | The real signing page (`apps/signer`): it re-decodes the transaction and signs with a real non-extractable WebCrypto key ("Ana's phone"). It offers the in-app key only. |
| `public/architecture.html` | "How it works": static page (no script) with the full system diagram and the trust design |
| `public/theme.css`, `frame-theme.css` | The site look. `frame-theme.css` only redefines the console's and signer's colour and font tokens; fonts are self-hosted from `@fontsource` |
| `src/shell.tsx` | The page around them: a guide, a role switch instead of email login, and the device panel. Ben, Cy and Safe hold *simulated* hardware keys (random keys in the worker, fake chain only). |

The demo-only routes live under `/demo/*` and are not part of the product API.

## Commands

```
npm run build -w @stellaros/demo-web   # → apps/demo-web/dist/
npm run start -w @stellaros/demo-web   # build + serve on http://127.0.0.1:8790/
npm run e2e   -w @stellaros/demo-web   # build + click through the whole story in headless Chromium
```

## Deploying to Vercel

The demo is published inside the public website, at **https://stellaros.org/demo/** (Vercel project `treasury-console-demo`, also at https://treasury-console-demo.vercel.app/demo/); the marketing site (`apps/site`) is the home page. The website is served from the **`demo-site` branch**, which contains only the built files of `apps/site/dist` (site at the root, this demo under `demo/`). Project settings that must stay this way: **Root Directory empty**, Framework "Other", production branch `demo-site`. A sub-folder Root Directory makes every deploy fail within about 2 seconds. The published `vercel.json` (written by `apps/site/assemble.ts`) also pins no install, no build and output `.`. The root `vercel.json` on `main` disables deploys of every source branch.

Publish only after a maintainer OKs the public change. Publish through a pull request merged on GitHub, so the deploying commit belongs to the repo owner.

**Normally:** run Actions → **publish** → Run workflow (from `main`). It runs every check, builds the website and opens the pull request into `demo-site`; a maintainer merges it with "Create a merge commit". `deploy-watch` then plays the demo story on the live site. **By hand** (the same steps):

```
npm run check && npm run e2e -w @stellaros/demo-web     # must pass; e2e also builds dist/
npm run website -w @stellaros/site                      # site + demo → apps/site/dist
(cd apps/site && PORT=8850 npx tsx serve.ts &) && E2E_BASE=http://127.0.0.1:8850/demo/ npx tsx apps/demo-web/e2e.ts
git worktree add ../demo-site demo-site                 # once
cd ../demo-site && git fetch origin demo-site && git checkout -B demo-site-publish origin/demo-site
find . -mindepth 1 -maxdepth 1 ! -name .git ! -name README.md -exec rm -rf {} +
cp -r ../stellaros/apps/site/dist/. . && git add -A && git commit -m "Website build from <sha>"
git push -f origin demo-site-publish    # then open a PR demo-site-publish -> demo-site and merge it
```

Vercel reports the result as a GitHub commit status on the merge commit ("Deployment has completed" or "Deployment has failed"). Read it with `curl -s https://api.github.com/repos/academiaseul/stellaros/commits/<sha>/statuses`.

Before publishing, check that no visible text says the codename: `grep -o "StellarOS[^\"]\{0,30\}" apps/site/dist/demo/*.js` should show only internal identifiers (such as `createdByStellarOS`). The key-registration messages no longer contain it (ADR 023).

`dist/vercel.json` here sets the demo's security headers for `serve.ts`; `assemble.ts` reuses them for `/demo/` on the website. The worker needs `'wasm-unsafe-eval'` for PostgreSQL in WebAssembly. Keep the public name neutral (decision Q1): never "StellarOS", never stellaros.org.

The demo is about 21 MB of files, almost all of it PostgreSQL in WebAssembly. A first visit downloads about 6 MB, if the host compresses `.js` and `.wasm` as Vercel's documentation says (not yet checked on the live site): `pglite.wasm` (10 MB) shrinks to about 3 MB, and the worker fetches PostgreSQL's files as `pglite.data.gz` (2.1 MB, written by `build.ts`) instead of the 6.3 MB `pglite.data`, inflates it and checks it has exactly the size recorded at build time. In a browser without `DecompressionStream`, or on any error or mismatch, PGlite fetches the plain `pglite.data` itself, and the first visit is about 10 MB. Later visits reuse the browser's cached copies.

To check the live site, open DevTools → Network on the demo with the cache disabled: `pglite.data.gz` should transfer about 2.1 MB with no `Content-Encoding`, `pglite.data` should not be requested, and `pglite.wasm` should show `Content-Encoding: br` or `gzip`.
