# StellarOS Explainer

**Paste any Stellar transaction and read, in plain English, exactly what it will do before anyone signs it.**

[![ci](https://github.com/academiaseul/stellaros-explainer/actions/workflows/ci.yml/badge.svg)](https://github.com/academiaseul/stellaros-explainer/actions/workflows/ci.yml) ![Networks: mainnet and testnet](https://img.shields.io/badge/Stellar-mainnet%20%7C%20testnet-2f5bd3) ![Integrations: Trustless Work and Reflector](https://img.shields.io/badge/integrations-Trustless%20Work%20%7C%20Reflector-1f7a3f) ![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-5c6370) ![Hackathon: Build Your Bridge 2026](https://img.shields.io/badge/hackathon-Build%20Your%20Bridge%202026-8a5a00)

**Live:** https://stellaros.org · no sign-up, no wallet, works on a phone.

Paste a transaction (its XDR) or a `web+stellar:tx` link. The Explainer turns it into plain sentences: who pays whom, how much of which asset, which signer changes it makes, which threshold each part needs, and what could go wrong. Anything it cannot fully explain is marked, so you know not to sign blind.

The website version runs entirely in your browser. There is no login and no wallet connection. It never signs, submits or stores anything, and it sends your transaction nowhere. The one optional extra, US dollar values for mainnet amounts, goes online only when you click its button, and sends only which assets to price (see below).

## Test it in three steps

1. Open **https://stellaros.org**.
2. Under the input box, click **a deposit into a Trustless Work escrow**. You see the escrow's full terms (amount, receiver, every role, the platform fee, each milestone), the token transfer the deposit authorises, and a reminder to check the escrow's contract ID.
3. Click **Circle USDC and XLM on mainnet**, then **Show US dollar values**. Each amount gets a dollar estimate from the Reflector oracle, read from two independent servers that must agree.

To go further, paste a transaction of your own: build one in [Stellar Lab](https://lab.stellar.org) or copy the XDR a wallet or dapp asks you to sign. Choose its network, mainnet or testnet, before you click **Explain**. Nothing is signed or submitted, so this is safe with a real transaction.

| A Trustless Work escrow deposit | US dollar values from Reflector |
| --- | --- |
| ![The Explainer on a Trustless Work escrow deposit](docs/screenshots/escrow.png) | ![US dollar values next to the exact amounts](docs/screenshots/usd-values.png) |

## Where Stellar is used

| What | How |
| --- | --- |
| Transactions | Decoded from their exact bytes (XDR) with the Stellar SDK, for mainnet and testnet. The transaction hash shown is the one that gets signed. |
| Smart contracts (Soroban) | Contract calls and their authorisation entries: what each signature approves. |
| [Trustless Work](https://github.com/Trustless-Work/trustless-work-smart-escrow) | Escrow contract calls (single-release and multi-release, versions 1 and 2) are read against Trustless Work's published contract interface. |
| [Reflector](https://reflector.network/docs) | Prices from Reflector's mainnet oracle contract [`CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN`](https://stellar.expert/explorer/public/contract/CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN), read through public Stellar RPC servers (`simulateTransaction`, read only). |

**No secrets.** This repository holds no keys, API keys or passwords, and the page has no backend: it is static files with a strict Content Security Policy.

> **Independent project.** StellarOS is not affiliated with, sponsored or endorsed by the Stellar Development Foundation. Stellar is a trademark of the Stellar Development Foundation.

## Why

On Stellar, a wallet asks you to approve a transaction it shows as a block of encoded data. People approve what they cannot read, and a payment cannot be undone. The Explainer works from the exact bytes that will be signed. It never paraphrases an intent, so what you read is what you sign.

## What it explains

On the website, from the transaction alone:

- **Payments** in XLM and issued assets, including path payments with conversions, with exact decimal amounts and the full asset code and issuer.
- **Account changes:** signers added, removed or reweighted, thresholds, master key weight and flags. Account merges are flagged as dangerous.
- **Fee bumps, time bounds, sequence numbers and memos.**
- **Claimable balances.** Balances with time conditions are marked as only partly explained.
- **Calls to the Stellar Asset Contract:** transfers, approvals and admin functions. Approvals are flagged as dangerous. XLM is always named. An issued asset such as USDC is named when the transaction itself proves which asset the contract is: a transaction prepared for the network lists the trustlines it touches, and a token contract's address is derived from its asset, so the one can be checked against the other. A token with the same code from another issuer is shown with that issuer.
- **Escrow contracts built with [Trustless Work](https://github.com/Trustless-Work/trustless-work-smart-escrow)** (single-release and multi-release, versions 1 and 2): deposits, milestone updates and approvals, releases, disputes and how they are settled, withdrawals of remaining funds, changes to the terms, and new escrows created through Trustless Work's deployer (with the new escrow's address, worked out from the transaction). The page shows the escrow's terms in full: amount, token, receiver, every role, the platform fee, and each milestone with the approvals it needs. A change to the terms or the milestones is flagged as dangerous, because it can change who gets paid, and so is a deposit into an escrow that has already been released or is in dispute. Each escrow is its own contract, so the page recognises Trustless Work's published interface, not its code: it always asks you to check that the contract ID is the escrow you expect.
- **What each contract call authorises.** The page lists every authorisation entry and the calls it approves. A contract call counts as fully explained only when its entries approve exactly that call and, beneath it, only what the contract is known to need (for an escrow deposit, the token transfer of that deposit). An entry that approves more, such as a token transfer slipped in next to an approval, is flagged as dangerous: the contract being called could use it.
- **Which threshold each part needs** (low, medium or high), for every account whose authority the transaction uses.
- **US dollar values, if you ask** (mainnet only). A button under "What it does" fetches prices from [Reflector](https://reflector.network/docs), an on-chain price oracle on Stellar, and shows a dollar estimate beside each exact amount, never instead of it. Details below.

### US dollar values from Reflector

- **Only when you click.** Until then the page makes no network request at all. Its Content Security Policy allows exactly two outside addresses, the two servers below.
- **Read from the chain.** Your browser asks two public Stellar RPC servers run by different operators ([Lightsail](https://rpc.lightsail.network/) and [Gateway](https://soroban-rpc.mainnet.stellar.gateway.fm)) to simulate a read of Reflector's mainnet oracle contract [`CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN`](https://stellar.expert/explorer/public/contract/CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN) (`decimals`, `lastprice`, and `price` at a given time). Nothing is signed or submitted. The servers see your IP address and the asset names, never your transaction.
- **Checked twice.** A price is shown only when both servers return exactly the same price for the same moment. If one server is a few minutes behind, the other is asked for its price at that same moment. If they disagree, either fails, or the price is more than 30 minutes old, the page shows no dollar values and says why.
- **Exact assets only.** XLM, and USDC and EURC from Circle's issuing accounts. A token with the same code from another issuer is never priced, so a look-alike asset never gets a dollar value.
- **Exact arithmetic.** Amounts and prices are integers (bigint); the value is rounded half up to the cent. Prices are shown with their time, and every value is marked as an estimate.

The code is in `apps/explain-web/src/prices.ts`, with tests against a fake server (agreement, one server behind, disagreement, wrong decimals, stale price, an unreachable server, look-alike assets, rounding).

The library (`packages/explainer`) does more when a program passes it account details it has looked up on the network:

- the signature weight each account needs and the weight already signed;
- a warning when a payment to an exchange that requires a memo (SEP-29) has none, or when the destination does not exist or has no trustline for the asset;
- issued assets in Stellar Asset Contract calls that the transaction itself does not name (see above);
- checks against an asset registry the program supplies (look-alikes of known assets, unverified issuers, issuers that can freeze balances or claw them back), for payments, token contract calls and escrow tokens.

The website does not look up accounts, so it shows none of these.

The output is regression-tested against a **golden corpus** of 22 transactions in `packages/explainer/corpus/`. Any change in an explanation fails the tests until it is reviewed.

## Run it locally

Node 22:

```bash
npm ci
npm run build     # the static site, in apps/explain-web/static-dist/
npm run preview   # serves it at http://127.0.0.1:8790 with the same security headers
```

There is also a small Node server version: `npm start`, then open http://127.0.0.1:8787. In that version your transaction is sent to that local server to be decoded. It has an `/api/explain` endpoint, limited to 30 requests a minute per address.

## How it is built

| Folder | What it is |
| --- | --- |
| `packages/explainer` | The decoder: XDR in, a structured explanation out. Pure and offline. Built on `@stellar/stellar-sdk`. |
| `packages/money` | Exact amounts as integers and decimal strings. Floating-point numbers are never used for money. |
| `apps/explain-web` | The web page and the optional Node server. Strict Content Security Policy; every value from a transaction is shown as text, never as HTML. |

Checks:

- `npm run check`: TypeScript strict type check plus all tests, including property-based tests with fast-check.
- `npm run build && npm run check:static`: checks what would be published. The page must load exactly the script that was built, pinned by its hash. The Content Security Policy must allow no inline or eval'd code and no framing, with network access only to the two price servers. And no Stellar secret key may appear in the output.

GitHub Actions runs all of these on every push and pull request (`.github/workflows/ci.yml`), and Dependabot proposes dependency updates weekly.

## Build Your Bridge hackathon

This project is entered in **Build Your Bridge** (Stellar Chile, Stellar Türkiye and Rise In, 8 to 20 December 2026), in the **Open / Builder Tools** track.

**What existed before 8 December 2026.** Everything in the first commit of this repository: the decoder for classic operations and Stellar Asset Contract calls, the golden corpus, the money library, the web page and the Node server. It was written as part of a larger private project. On 7 December 2026 it was prepared for publication here: the StellarOS name and notices on the page, the root build files and this README.

**What we built during the hackathon** (every commit after the first one):

- Explanations for escrow contracts built with [Trustless Work](https://docs.trustlesswork.com) (see above), written from the source code of their [open-source contracts](https://github.com/Trustless-Work/trustless-work-smart-escrow). They are covered by 48 unit tests and 8 new corpus transactions: a deposit, a release, a dispute settlement, a change of terms, a new escrow, a call with the wrong shape (which stays "not fully explained"), a deposit into an escrow that has already been released, and an approval that carries a hidden token transfer. A dispute settlement shows each payout in the token's smallest unit, because the call does not say which token the escrow holds.
- The authorisation check and the list of authorisations on the page (see above), for every contract call, not only escrows.
- Naming issued assets such as USDC from the transaction's own footprint (see above), so a prepared USDC transfer is fully explained on the website with no network access. One more corpus transaction covers it.
- The library's asset-registry checks now also cover Stellar Asset Contract calls and escrow tokens; before, they ran only for classic operations. One existing corpus transaction changed as a result: a USDC transfer whose registry says the issuer can freeze balances now carries that caution, as a USDC payment already did.
- A second example on the page: a deposit into a Trustless Work escrow.
- This README's quick test, Stellar overview and screenshots.
- Continuous integration: every push and pull request is type-checked, tested, built and its published files checked.
- Optional US dollar values from the [Reflector](https://reflector.network/docs) price oracle, cross-checked between two public servers (see above), with a third example on the page: a mainnet payment of Circle USDC and XLM between made-up accounts, never submitted, to try them.

**AI assistance.** Most of this code was written by an AI coding assistant (Claude, by Anthropic), directed and reviewed by the team.

## License

[Apache-2.0](LICENSE).
