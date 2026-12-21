# Marketing site (`apps/site`)

A static marketing site for the platform, in English at `/` and in Spanish at `/es/` (home and Security page). The public Treasury Console demo (`apps/demo-web`) runs inside it, unchanged, under `/demo/` (https://stellaros.org/demo/). It has no server, no analytics, no third-party scripts and no network requests.

## Commands

```
npm run build -w @stellaros/site       # → apps/site/dist/
npm run start -w @stellaros/site       # build + serve on http://127.0.0.1:8850/
npm run capture -w @stellaros/site     # re-capture product screens from the demo (build apps/demo-web first)
npx tsx apps/site/og.ts                # re-render public/og.png and public/og-es.png (the social-sharing images) from the built heroes
```

Settings are environment variables read at build time:

| Variable | Default | Meaning |
| --- | --- | --- |
| `SITE_BRAND` | `Treasury Console` | Public brand everywhere on the page. **Decision Q1:** do not use "StellarOS" until SDF consents in writing. |
| `SITE_URL` | `https://stellaros.org/` | Absolute `https://` URL with a trailing slash (the build fails otherwise), for the canonical and `og:` links, `robots.txt`, `sitemap.xml`, `security.txt` and the address shown in the demo picture |
| `SITE_ALSO_AT` | `https://treasury-console-demo.vercel.app/` | Other addresses serving the same files, comma-separated (empty: none), listed as extra `Canonical:` lines in `security.txt` (RFC 9116) |
| `SITE_CONTACT` | `mailto:jay@quorelia.org` | Contact link for every contact button; a `mailto:` address is also shown in the footer. Set it empty to show an on-page "coming soon" note instead. `assemble.ts` fails if any page, the demo's included, links another `mailto:` address |
| `SITE_MOTTO`, `SITE_MOTTO_ES` | `Decide together. Sign apart.`, `Decidir juntos. Firmar por separado.` | The footer motto in English and in Spanish (empty: none) |
| `OPEN_SOURCE_URL` | unset | Public repository URL. Until it is set, `assemble.ts` fails on any "open source" wording |

## Honesty rules for the copy

- **What can be claimed:** only what is built. Capabilities are split into "Built · testnet preview" and "Roadmap"; nothing is called live until the pilot is deployed. Architecture items are marked Now, Roadmap or Never.
- **Images:** the product screens in `public/img/` are real captures from the demo (`capture.ts`). The hero's "Invoice 1042" card is labelled "Demo".
- **What not to add:** customers, metrics, certifications, legal entities or partnerships that don't exist. Nothing may imply SDF affiliation.
- **Build-time guards:** `assemble.ts` scans every `.html` page in `dist/` (site and demo) and fails, naming the file, line and text, on "open source" while `OPEN_SOURCE_URL` is unset, on a `mailto:` address other than `SITE_CONTACT` (a `?subject=…` is allowed), and on the codename. Scripts (`.js`) are scanned for "open source" and the contact address, but not for the codename: the minified demo code contains internal identifiers such as `stellaros-signer`. Setting `SITE_CONTACT` empty also needs the hard-coded address removed from `apps/demo-web/src/shell.tsx` and `apps/demo-web/public/architecture.html`, or the build fails. The Security page (`src/security.html`, `src/security.css`) is built with the same placeholders as the homepage, plus `.well-known/security.txt` from `src/security.txt`. The public Explainer (`apps/explain-web`) is assembled under `/explain/` with its own CSP.
- **Spanish pages:** `src/es/index.html` and `src/es/security.html` are translations of the English pages (neutral Latin American Spanish, "tú"). Every statement must stay as true, and exactly as strong, as the English one. The build checks each pair (`src/translations.ts`, unit-tested): the same tags, classes, ids and link targets in the same order, and text in the same places, so a translation cannot drop or add a sentence, a link or a warning; and the English fingerprint recorded in the Spanish page's first comment must match the English page, so any change to an English page fails the build until its translation says the same again and records the new fingerprint. The "open source" guard also catches "código abierto" and "fuente abierta". The demo and the Explainer stay in English: Spanish links to them carry `hreflang="en"` and say so where it matters. `site.ts` picks its few visible words (menu, copy button, animation toggle) from the page's `lang`.

## Design system

Defined in `src/site.css`:

- **Look:** a single dark theme.
- **Colour:** one "starlight" accent; amber only for pending states.
- **Type:** Newsreader (a serif, with its italic) for the hero headline, Sora for the other display text, IBM Plex Sans for body, IBM Plex Mono for readouts. All are self-hosted, so the CSP stays `'self'`-only.
- **Hero sky:** a band of star dust drawn by `site.ts` on a canvas behind the hero (seeded, so the same for every visitor; about 100,000 particles added straight into the pixels in 10 ms slices). It thins out behind the text and the diagram. Its colours are three RGB triplets on `.hero .dust` in `site.css` (`--dust-1` to `--dust-3`); without the script the canvas stays empty.
- **Stirring the sky:** with a mouse or a pen, the dust near the pointer gives way, brightens and drifts back home on a spring (`site.ts`, the constants under "Stirring"). Only the 32 px cells where something moved are painted again, and nothing runs while the pointer rests or is away; a slow computer moves it every other frame, and one too slow for that keeps the still sky. Nothing moves on touch screens, under `prefers-reduced-motion` or while the visitor has paused the hero's animation (the same button). Until a mouse stirs it, the sky is pixel for pixel the one drawn before stirring existed, so `og.png` does not change; after a stir it settles back to within one level of rounding.
- **Spacing:** a 4 px scale.
- **Radii:** 4, 8 and 12 px.
- **Grid:** 12 columns, 1200 px wide.
- **Motion:** 160 ms hover transitions, plus one continuous hero animation that pauses off-screen and is switched off under `prefers-reduced-motion`. The dust fades in once (no fade under `prefers-reduced-motion`) and moves only when a mouse stirs it.

Icons are Lucide (`lucide-static`, ISC licence), inlined at build time.

## Deploying

This is the main website: https://stellaros.org/ (since 2026-12-11; the Vercel project's own address, https://treasury-console-demo.vercel.app/, serves the same files), with the demo inside it at `/demo/`. `npm run website -w @stellaros/site` builds the demo and the site, then `assemble.ts` copies the demo into `dist/demo/` and writes the only `vercel.json` Vercel reads:

- **Redirects:** `/demo` → `/demo/` and `/es` → `/es/` (relative URLs need the slash); the earlier addresses `/platform/…` → `/…` and `/architecture.html`, `/console.html`, `/signer.html` → `/demo/…`.
- **Headers:** the site keeps its strict CSP (`connect-src 'none'`, `frame-ancestors 'none'`). `/demo/…` gets the demo's CSP (`'wasm-unsafe-eval'`, workers, same-origin frames). `/demo/console.html` and `/demo/signer.html` also get `X-Robots-Tag: noindex, nofollow`: they only work inside the demo's frames. The rules never set the same header on the same path, so the result does not depend on rule order; `assemble.ts` checks this on every file.
- **Search:** `build.ts` writes `robots.txt` (everything allowed, so crawlers can see the noindex header) and `sitemap.xml` (both home pages and both Security pages, `/demo/`, `/demo/architecture.html`, `/demo/verify.html` and `/explain/`, dated with the build day), both from `SITE_URL`. Each English and Spanish page links the other with `<link rel="alternate" hreflang>`.

`npm run start -w @stellaros/site` serves the assembled `dist/` on :8850 with those redirects and headers (`serve.ts` reads `vercel.json`). Publish `dist/` to the `demo-site` branch as described in `apps/demo-web/README.md`.

After changing the hero, re-render the social images: `npx tsx build.ts && npx tsx og.ts && npx tsx build.ts`.
