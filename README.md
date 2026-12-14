# StellarOS Explainer

**Paste any Stellar transaction and read, in plain English, exactly what it will do before anyone signs it.**

![Networks: mainnet and testnet](https://img.shields.io/badge/Stellar-mainnet%20%7C%20testnet-2f5bd3) ![Integrations: Trustless Work and Reflector](https://img.shields.io/badge/integrations-Trustless%20Work%20%7C%20Reflector-1f7a3f) ![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-5c6370) ![Hackathon: Build Your Bridge 2026](https://img.shields.io/badge/hackathon-Build%20Your%20Bridge%202026-8a5a00) ![Hackathon: Stellar Hacks Full Orbit](https://img.shields.io/badge/hackathon-Stellar%20Hacks%3A%20Full%20Orbit-8a5a00)

**Live:** https://stellaros.org · no sign-up, no wallet, works on a phone.

Paste a transaction (its XDR), a `web+stellar:tx` link or a transaction hash. The Explainer turns it into plain sentences: who pays whom, how much of which asset, which signer changes it makes, which threshold each part needs, and what could go wrong. Anything it cannot fully explain is marked, so you know not to sign blind.

The website version runs entirely in your browser. There is no login and no wallet connection. It never signs, submits or stores anything, and it sends your transaction nowhere. The page goes online in two cases only, both your choice: when you paste a transaction hash, it fetches that transaction from two public servers; and US dollar values for mainnet amounts go online only when you click their button, sending only which assets to price (see below).

## Test it in three steps

1. Open **https://stellaros.org**.
2. Under the input box, click **a deposit into a Trustless Work escrow**. You see the escrow's full terms (amount, receiver, every role, the platform fee, each milestone), the token transfer the deposit authorises, and a reminder to check the escrow's contract ID.
3. Click **Circle USDC and XLM on mainnet**, then **Show US dollar values**. Each amount gets a dollar estimate from the Reflector oracle, read from two independent servers that must agree.
4. Click **Explain a transaction recorded on testnet a few seconds ago**. The page fetches a real, live testnet transaction by its hash from two independent servers, checks that they agree and that the bytes have that hash, and explains it, with its result and ledger.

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
| Transaction lookup | A pasted transaction hash is read with `getTransaction` from two public RPC servers per network, run by different operators, and the hash is recomputed from the returned bytes (details below). |
| Account state | Accounts, trustlines and data entries are read with `getLedgerEntries` from the same two servers per network, and shown only when both return the same entries. |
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
- **A transaction by its hash** (mainnet and testnet), when it was recorded in the last 7 days or so. Details below.
- **Account checks, if you ask** (mainnet and testnet), and **any account by its ID.** A button reads the accounts the transaction touches from two servers and adds what it finds. Details below.
- **US dollar values, if you ask** (mainnet only). A button under "What it does" fetches prices from [Reflector](https://reflector.network/docs), an on-chain price oracle on Stellar, and shows a dollar estimate beside each exact amount, never instead of it. Details below.

### A transaction by its hash

Paste a 64-character transaction hash instead of the XDR, choose its network and click **Explain**.

- **Two servers, run by different operators,** are asked for it with `getTransaction`: [Lightsail](https://rpc.lightsail.network/) and [Gateway](https://soroban-rpc.mainnet.stellar.gateway.fm) on mainnet, the [Stellar Development Foundation's testnet server](https://soroban-testnet.stellar.org) and [Gateway](https://soroban-rpc.testnet.stellar.gateway.fm) on testnet. They see your IP address and the hash, nothing else.
- **They must agree** on the transaction's bytes, its result and the ledger it was recorded in. If one has it and the other doesn't, or they differ in anything, nothing is explained and the page says why.
- **The hash is checked here.** The page computes the hash of the bytes the servers returned, for the network you chose, and explains them only if it is the hash you pasted (or, for a fee-bump, the hash of the transaction inside it). So even two servers agreeing on the wrong bytes are caught.
- **What you see:** an "Already on the ledger" panel (succeeded or failed, the ledger number and time, what was checked, and a link to look it up on stellar.expert), then the usual explanation of exactly what the transaction does.
- **About 7 days of history.** Public RPC servers keep roughly the last week. An older transaction is reported as not found, never guessed: paste its XDR instead. The link **Explain a transaction recorded on testnet a few seconds ago** always has a fresh one.

### Account checks

A transaction alone does not say whether it will work. One click on **Check the accounts** reads the live state it depends on and adds it to the explanation.

- **Only when you click.** Your browser then asks the same two servers per network for ledger entries (`getLedgerEntries`): the signing accounts, each payment's destination, its trustline and its memo setting, and the issuer of every asset. They see your IP address and those account IDs, never the transaction.
- **They must agree.** A result is shown only when both servers return exactly the same entries. They are asked up to three times, because one can be a ledger behind; if they still differ, or one fails, nothing is shown and the explanation stays as it was.
- **What it adds to the warnings:** the destination does not exist; the destination has no trustline for the asset, or one the issuer has not authorised; the destination asks for a memo and the transaction has none; the issuer can freeze the asset or claw it back; the issuer does not exist.
- **Sequence number:** already used, not valid yet (other transactions must go first), or the next one.
- **Who must sign, in numbers.** For each signing account: the weight the transaction needs and the weight of the signatures already attached.
- **What the signers mean.** For each signing account, in sentences: who can pay alone, who can change the signers alone, the fewest signatures needed, and whether one lost key would lock the account. The lost-key check is the vault rules' lockout rule (`packages/policy`, rule C1) run on what the chain shows.
- **An account ID on its own.** Paste a `G…` address to see its balance, sequence number, home domain (its own claim), what it can do to holders of assets it issues, its signers and thresholds, and the same sentences.
- **Limits.** The chain does not say who holds a key or on what device, so the rules about people and devices are not applied. For a transaction already on the ledger, the state is today's, not the state when it was recorded. Contract (`C…`) and muxed destinations are checked by their base account only; contract token balances are not read.

### US dollar values from Reflector

- **Only when you click.** Until then the page makes no network request for prices. Its Content Security Policy allows exactly four outside addresses: the two mainnet servers below, which also look up mainnet hashes, and the two testnet servers that look up testnet hashes.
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

With account checks (above) the website now supplies the first two, and the issuer's freeze and clawback settings from the issuer's own account. It has no asset registry, so it does not judge look-alikes or verify issuers.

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
| `packages/policy` | The vault rules: a checker for multisig signer setups (who can pay, who can change signers, what happens when a key is lost) and a compiler from people and roles to weights and thresholds. Pure, property-tested against brute force. The account checks use its lockout rule. |
| `apps/explain-web` | The web page and the optional Node server. Strict Content Security Policy; every value from a transaction is shown as text, never as HTML. |

Checks: `npm run check` (TypeScript strict type check plus all tests, including property-based tests with fast-check).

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
- Optional US dollar values from the [Reflector](https://reflector.network/docs) price oracle, cross-checked between two public servers (see above), with a third example on the page: a mainnet payment of Circle USDC and XLM between made-up accounts, never submitted, to try them.

## Stellar Hacks: Full Orbit

This project is also entered in **Stellar Hacks: Full Orbit** (DoraHacks, sponsored by the Stellar Development Foundation, 14 to 29 December 2026). It is the same project as our Build Your Bridge entry above: everything listed there existed before 14 December and is not part of what we submit for Full Orbit.

**Where the Full Orbit work is.** On the [`full-orbit`](https://github.com/academiaseul/stellaros/tree/full-orbit) branch, so that `main` stays exactly as judged for Build Your Bridge. Every commit on that branch after [`53b633c`](https://github.com/academiaseul/stellaros/commit/53b633c) was made from 14 December on.

**Built during Full Orbit** (from 14 December 2026):

- **Explain a transaction by its hash**, cross-checked between two independent servers per network and verified against the hash computed in the browser (see "A transaction by its hash" above), with an "Already on the ledger" panel and a link to explain a live testnet transaction. For a recorded transaction whose time limit has passed since, the "expired: it will be rejected" danger becomes a note, because it was valid when recorded. Covered by 20 unit tests against a fake server: agreement, disagreement on bytes, result or ledger, a hash that doesn't match, a testnet transaction looked up as mainnet, fee-bumps, servers that fail, and the expiry note.
- **Account checks, cross-checked between the two servers** (see "Account checks" above): destinations, trustlines, memo settings, issuers, the sequence number, signing weights, and what each signing account's signers mean; plus looking up any account by its ID. Covered by 29 unit tests against a fake server: agreement, a retry when one server is a ledger behind, lasting disagreement, a server that returns entries nobody asked for or another account's entry, decoding, each signer sentence, and each finding.

**Brought over, not built, during Full Orbit.** On 14 December 2026 we copied `packages/policy` (the vault rules: 330 lines and 29 tests) from the larger private project this Explainer comes from, without its history. It existed before 14 December and is not part of what we submit as new work. We brought it over because the next feature, account checks ("who can sign for this account, and is that setup safe?"), builds on it: the account checks listed above use its lockout rule.

**Evidence: real transactions explained by their hash** (14 December 2026). The servers keep these for about 7 days; stellar.expert keeps them longer.

| Network | Transaction hash | What the page shows |
| --- | --- | --- |
| testnet | [`a19c251b…0be9d9e2`](https://stellar.expert/explorer/testnet/tx/a19c251b9c3e137ebc7a4f623e28f02a74bbaf8c636989f5b9b50d720be9d9e2) | succeeded in ledger 6247269; a contract call (`new_sell_order`) to a contract the Explainer does not know, so it is marked "not fully explained" |
| testnet | [`6d80004c…37a23afb`](https://stellar.expert/explorer/testnet/tx/6d80004ce7f9323782deb8e97a5aed19c70726b03873e083102845a537a23afb) | succeeded in ledger 6247249; closes an account and sends all its XLM to another, flagged as dangerous |
| mainnet | [`db5d3a7d…fe7ff2a1`](https://stellar.expert/explorer/public/tx/db5d3a7ddd95f19ceffd56d212a5788f1a306a156307960293ae8c3dfe7ff2a1) | succeeded in ledger 65993718; cancels an exchange offer for an asset named FAKE |

**AI assistance (both entries).** Most of this code was written by an AI coding assistant (Claude, by Anthropic), directed and reviewed by the team.

## License

[Apache-2.0](LICENSE).
