# StellarOS Corporate Identity Guidelines 1.0

Design direction: **Stellar Horizon**. Cosmic in character, institutional in credibility, minimal in execution.

This document describes the identity as it is built in this repository. Where a rule has a file behind it, the file is named. The files in [`brand/`](../brand/) are the reusable assets.

StellarOS is an independent project. It is not affiliated with, sponsored or endorsed by the Stellar Development Foundation, and the pages say so. That sentence is part of the identity: do not remove it from a layout.

## 1. The logo

The logo is a **four-pointed star above a lit planetary horizon**, with the name set as `Stellar` in white and `OS` in blue running into violet. The founder's original artwork is the master. Nothing here replaces it.

| Asset | File | Use |
| --- | --- | --- |
| Full logo (master artwork) | `apps/site/public/img/stellaros-logo.png` | Presentations, social cards, the README |
| Mark | `brand/stellaros-mark.svg` | Website navigation, application header, favicon |
| Mark, fixed sizes | `brand/stellaros-mark-{16,32,64,180,512}.png` | Avatars, touch icons, places that take no SVG. The website ships the 64 px one as its fallback tab icon |
| Star, colour | `brand/stellaros-star.svg` | On dark imagery where the tile would be a box |
| Star, one colour | `brand/stellaros-star-mono.svg` | Print, engraving, single-ink uses; takes `currentColor` |

The mark and the star are vector drawings made from the master artwork so the logo stays sharp at 16 px. They follow its geometry: four equal points with concave sides, the horizon as one arc over the star's upper half. The same drawing is used everywhere: the files here, the site's navigation and tab icon, and the headers of the demo and the Explainer.

**Wordmark.** In running interface the name is live text, not a picture: Sora 600, `Stellar` in Stellar White and `OS` in the gradient Electric Blue → Cosmic Violet. The gradient on `OS` is the one place violet touches text.

**Rules**

- Clear space: at least a third of the mark's width between the mark and the name, and half its width to anything else.
- Smallest size: 16 px for the mark, 20 px when it sits beside the wordmark.
- On a light ground use the one-colour star in Cosmic Black; never place the colour mark on a mid-tone.
- Do not redraw the star, tilt it, add points, change the horizon to a full ring, add a glow outside the tile, or set the name in another typeface.

## 2. Brand architecture

StellarOS is the master brand. Products are named under it, in words, never with their own symbols.

| Name | What it is | How it is written |
| --- | --- | --- |
| **StellarOS** | The project and the website | Mark + wordmark |
| **StellarOS Treasury Console** | The approval console and its demo | Mark + wordmark, with `TREASURY CONSOLE` as the small line |
| **StellarOS Explainer** | The transaction explainer | Mark + wordmark, with `EXPLAINER` as the small line |
| **StellarOS Developer** | API keys, webhooks, SDK and reference | Planned: mark + wordmark, with `DEVELOPER` as the small line. Today it is the Developers section of the website and the docs, with no header of its own |

**Quorelia** is the organisation developing StellarOS. It appears in words ("Developed by Quorelia") in the footers of the website, the demo and the Explainer, and on the team section. It has no lockup with the StellarOS mark.

## 3. Colour

One accent. Everything else is a neutral or a state.

| Name | Value | Role |
| --- | --- | --- |
| Cosmic Black | `#070A12` | Page ground |
| Orbital Navy | `#101722` | Raised surfaces: panels, cards, inputs |
| Stellar White | `#F3F6FC` | Primary text |
| Silver | `#A7B3C6` | Secondary text |
| Electric Blue | `#64BFFF` | The interaction accent: primary button, links, focus ring, the active step |
| Cosmic Violet | `#7656F4` | Brand only: the `OS` gradient and brand imagery. Never a button, link or state |

Supporting neutrals in code: `#0B0F18` and `#172130` (steps between black and navy), `#8792A4` (tertiary text on the website), `#93A0B5` (secondary text in the product), hairlines at 11% and 20% of a cool white.

**States.** A state is never shown by colour alone: it always has a word or an icon.

| State | Value | Used for |
| --- | --- | --- |
| Confirmed, safe | `#72D6A3` | Confirmed payments, passing checks |
| Needs attention | `#F1C46C` | Waiting for signatures, testnet notices, points to check |
| Danger, failed | `#FF8A7A` | Failed payments, do-not-sign warnings |
| Information | Electric Blue | Notes |

**Contrast.** Text meets WCAG 2.2 AA: 4.5:1 for normal text and 3:1 for large text. Stellar White on Cosmic Black is about 18:1, Silver about 9:1, Electric Blue about 10:1, and the tertiary grey stays above 4.5:1 on every surface it sits on. The violet end of the `OS` gradient is about 4:1; it is part of the logotype, not body text.

The tokens live in `apps/site/src/site.css` (`:root`), `apps/demo-web/public/theme.css`, `apps/demo-web/public/frame-theme.css` (the console and signing page inside the demo) and the Explainer page's style block. Change a value in all four.

## 4. Typography

Two voices and a technical one. Do not add a fourth family.

| Family | Role |
| --- | --- |
| **Newsreader** (serif, 400, with its italic) | Headlines. The editorial voice. The italic carries the second half of a thought ("*Sign apart.*") |
| **IBM Plex Sans** | Body text, labels, buttons, navigation |
| **IBM Plex Mono** | Technical data only: transaction hashes, account IDs, amounts in tables, API examples, status chips |
| **Sora** (600) | The wordmark and product-interface headings |

Scale on the website: 12 · 14 · 16 · 18 · 22 px, the hero's supporting line 18–21 px, section headings 28–40 px, the hero 44–72 px. Line length stays near 66 characters. Spacing follows an 8 px rhythm (4, 8, 12, 16, 24, 32, 48, 64, 96, 128).

One thing is loudest on each screen. On the home page it is the headline; in the console it is the payment being reviewed.

## 5. The horizon and the sky

The horizon from the logo is the site's signature: one arc, lit from behind, at the foot of the hero and of the closing section. The star dust above it is a sky, not a subject: it thins out behind text and the diagram, and it holds still for visitors who ask for reduced motion.

Use the arc once per view. Do not put glows on cards, do not stack gradients, and do not use glass blur as decoration.

## 6. Components

| Component | Rule |
| --- | --- |
| Primary button | Electric Blue fill, dark text, 44 px high, 8 px radius; a compact 36 px size in the navigation bar. One per group of actions |
| Secondary button | Hairline border on the ground colour, white text |
| Quiet link | Underlined Silver text with an arrow; for the third action in a group |
| Surface | Orbital Navy with a hairline border, 8–12 px radius, no shadow unless it floats |
| Focus | 2 px Electric Blue outline, offset 2–3 px, on every interactive element |
| Icons | Lucide, 1.6 px stroke, decorative only; a label always accompanies them |
| Status chip | Mono, a coloured dot plus the words |

**The four states of any screen** are designed, not left to chance:

- Empty: say what belongs here and how to add the first one.
- Loading: say what is being loaded.
- Error: say what failed and what to do next.
- Success: say what was saved or sent.

## 7. Voice

Plain words, short sentences, the reader as "you". Say what the product does today and name what is not built yet. Never invent customers, certifications, partnerships or guarantees.

The website keeps these statements, and a redesign never removes one from a page that has it: testnet only; no real funds in the demo; no independent security review yet; what exists now versus the roadmap; independence from the Stellar Development Foundation. The home page and the Security page carry all five.

The motto is **"Decide together. Sign apart."** In Spanish: **"Decidir juntos. Firmar por separado."**

## 8. Marketing site and product

The same brand at two volumes. The website is cinematic: the serif, the horizon, the sky. The product is quiet: the same colours and the same mark, Plex Sans and Mono, no imagery, and density that suits someone approving payments all day.
