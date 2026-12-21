# Signing page (architecture §8, ADR 023)

The separate signing origin. Approvers open it from the console with a one-time link in the URL fragment:

| Link | What the page does |
| --- | --- |
| `#round=…&ticket=…` | Fetches the payment round, re-decodes the transaction with the open-source Explainer, stops on any mismatch, and signs with the in-app key, Freighter, or another wallet (paste) |
| `#setup=…` | Vault setup: lists each signer of the plan with name, type and key code, and the signing rules worked out on the page from the plan's thresholds and weights (not the server's description); checks those safety rules on the device (no single person can pay alone, approvers alone cannot change signers, losing any one key or all in-app keys still leaves signer changes possible, a hardware-type cold backup), that the setup transaction adds exactly those keys and weights, sets the plan's thresholds, and does nothing else, that the plan lists this page's own in-app key (if any) as an in-app key, and that the transaction is for the network shown (it stops, with nothing signed, on any difference or broken rule: `src/setup-check.ts`, and the network check in `src/main.ts`); shows the codes of the keys decoded from the transaction itself for the phone check (each code and key type with its owner, and the roles), and the network it is signed for; then signs it with a throwaway key held only in memory. Each key's holder, role and type (apart from this page's own in-app key) are still the server's word, and so are the exact thresholds and weights as long as they keep the rules |
| `#register=…` | Signing-key registration: shows whose account it is, builds the v2 registration message itself, has the key sign it, checks the signature, and shows the 16-character key code. It says an email alert is being sent only when the server answers `alertsEmailed: true`; otherwise it asks the person to tell their admins themselves |

A key held in this page (the in-app key) can never reach a vault's quorum on its own (rule C3). The page loads no third-party script at runtime and pins its one script with a Subresource Integrity hash.

## Commands

```
npm run start -w @stellaros/signer          # development build + serve on http://127.0.0.1:8789 (API at :8788)
npm run e2e:register -w @stellaros/signer   # key registration in headless Chromium: real API, console and this page (about 15 s)
```

The development server (`serve.ts`) sends the production security headers except HSTS, so the e2e runs under the production CSP.

## Production build

```
SIGNER_PRODUCTION=1 API_ORIGIN=https://<the API> npm run build -w @stellaros/signer
API_ORIGIN=https://<the API> npm run check:dist -w @stellaros/signer
```

- `API_ORIGIN` is the Railway API's address. It must be a bare https origin with a public DNS name: no path or trailing slash, no IP address, no `localhost`, no private name such as `*.railway.internal`, no name ending in a dot, and no codename. Anything else stops the build.
- The bundle leaves out the development shortcuts (the `x-dev-person` header, the `/demo/*` routes, the testnet setup panel).
- `dist/` then holds exactly `index.html`, `app.js`, `build.json` (the script's hashes) and `vercel.json` (static hosting and the security headers: CSP with `connect-src` set to the API only, no framing, HSTS, no-store). The build checks this and refuses to finish on any loopback address, codename (in any case, in any file), development wording or route. In production the in-app key's browser database is named `signing-keys`; development builds and the public demo keep `stellaros-signer`, so keys already made there still load. `check:dist` repeats the check.
- The rules are in `build-lib.ts`; `test/production.test.ts` covers them.

## Publishing

The signing page deploys from the **`signer-site` branch**, which holds only the built files and a neutral `README.md`, never the source tree or the root `vercel.json` (which disables deploys of every source branch). It works like the website's `demo-site` branch.

Publish only after a maintainer OKs it, through a pull request merged on GitHub:

1. Actions → **publish** → Run workflow (from `main`): target **signer**, `api_origin` = the Railway API's address (for example `https://api.example.com`).
2. The workflow runs every check, the registration e2e, the production build and `check:dist`, then opens a pull request into `signer-site`. On its first run it creates `signer-site` with only the README. It never merges.
3. A maintainer reads it and merges with **Create a merge commit**. Vercel deploys that commit.

### One-time setup (a maintainer)

- **DNS:** a record pointing the signing subdomain (for example `sign.academiaseul.com`) to Vercel.
- **Vercel project** for the signing page: a neutral name, connected to this repo, production branch `signer-site`, **Root Directory empty**, Framework "Other", and the domain added. Set Git → Ignored Build Step to "Only build production", so this project does not also build `demo-site` or publish branches. No environment variables or secrets: the API address in the page is public.
- **Railway:** `SIGNER_ORIGIN` set to the signing page's address exactly (for example `https://sign.academiaseul.com`; no trailing slash).

**The address is permanent.** In-app keys live in the browser storage of the signing page's origin, so a new address means every in-app key must be registered again. Changing the API's address only needs a new publish.

Freighter needs no extra CSP source: `@stellar/freighter-api` talks to the extension with `window.postMessage` on the page's own origin. Ledger over WebHID will need `hid=(self)` in the `Permissions-Policy` (`build-lib.ts`).
