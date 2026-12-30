# StellarOS Explainer

**Paste any Stellar transaction and read, in plain English, exactly what it will do before anyone signs it.**

[![ci](https://github.com/academiaseul/stellaros/actions/workflows/ci.yml/badge.svg)](https://github.com/academiaseul/stellaros/actions/workflows/ci.yml) ![Networks: mainnet and testnet](https://img.shields.io/badge/Stellar-mainnet%20%7C%20testnet-2f5bd3) ![Integrations: Trustless Work and Reflector](https://img.shields.io/badge/integrations-Trustless%20Work%20%7C%20Reflector-1f7a3f) ![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-5c6370) ![Hackathon: Build Your Bridge 2026](https://img.shields.io/badge/hackathon-Build%20Your%20Bridge%202026-8a5a00) ![Hackathon: Stellar Hacks Full Orbit](https://img.shields.io/badge/hackathon-Stellar%20Hacks%3A%20Full%20Orbit-8a5a00)

**Live:** the Explainer at **https://stellaros.org/explain/** · no sign-up, no wallet, works on a phone. The project's home is https://stellaros.org, with the Treasury Console demo at https://stellaros.org/demo/.

## The whole project: open-source treasury infrastructure on Stellar

StellarOS is non-custodial treasury and payment infrastructure for teams that move stablecoins on Stellar. A team proposes a payment, the Explainer says exactly what the transaction does, approvers sign **on their own devices**, the network enforces the vault's signing thresholds, and every step lands in a hash-chained audit log. **StellarOS never holds a key that can move customer funds.**

**Treasury Console** is the reference application built on it. Try the whole flow in your browser: **[the Treasury Console demo](https://stellaros.org/demo/)** (a simulated network; nothing leaves your browser).

| Part | What it does |
| --- | --- |
| `packages/explainer` | Transaction bytes → plain-language explanation and warnings (golden corpus) |
| `packages/lookup`, `packages/cli` | Hash and account lookups cross-checked between two servers; price guard; the `stellaros-explain` command |
| `packages/policy` | Vault signer-setup rules C0–C11 and the compiler, property-tested against brute force |
| `packages/sdk` | TypeScript client for the developer API: propose, read, check the audit chain yourself, verify webhooks. Never signs. |
| `packages/kernel` | Payment proposal state machine, signature assembly, sequence lanes, SEP-53 messages |
| `packages/chain-stellar` | Stellar RPC access, cross-checked reads that fail closed, and a fake chain for tests |
| `packages/db`, `packages/audit` | Postgres schema and migrations (PGlite in tests); hash-chained audit log and its independent verifier |
| `packages/money` | Exact amounts: bigint and decimal strings, never floats |
| `apps/api`, `apps/console` | The API (magic-link sign-in, sessions, signing tickets, vault setup) and the console it serves |
| `apps/signer` | The separate signing page: re-decodes and explains the bytes in the browser, then signs |
| `apps/demo-web`, `apps/site` | The in-browser demo and the Treasury Console website |
| `apps/explain-web` | This page |

Architecture, trust invariants and decision records: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Testnet experiments: [docs/spikes](docs/spikes). Security: [SECURITY.md](SECURITY.md). Contributing: [CONTRIBUTING.md](CONTRIBUTING.md). Roadmap: [ROADMAP.md](ROADMAP.md). API keys for systems: [docs/API_KEYS.md](docs/API_KEYS.md). Running the API: [apps/api/.env.example](apps/api/.env.example).

**Status: testnet only.** The server refuses mainnet until an independent security review is done and the fee-payer key is in a hardware-backed key service. Ledger signing and a second-person check of new keys are not built yet. Do not use it with real funds.

**What is new and what existed before.** Treasury Console, the payment engine, the API, the console, the signing page, the demo and the website were built before both hackathons, in a private repository, and were published here as one snapshot in December 2026 under Apache-2.0; their earlier history stays private. The hackathon work is listed in "Build Your Bridge hackathon" and "Stellar Hacks: Full Orbit" below.


Paste a transaction (its XDR), a `web+stellar:tx` link or a transaction hash. The Explainer turns it into plain sentences: who pays whom, how much of which asset, which signer changes it makes, which threshold each part needs, and what could go wrong. Anything it cannot fully explain is marked, so you know not to sign blind.

The website version runs entirely in your browser. There is no login and no wallet connection. It never signs, submits or stores anything, and it sends your transaction nowhere. The page goes online in these cases only, each one your choice: when you paste a transaction hash, it fetches that transaction from two public servers; when you paste an account ID, it reads that account from the same two servers; when you click **Check the accounts**, it reads the accounts the transaction touches; when you click **Show US dollar values**, it reads prices for mainnet amounts from two price oracles, sending only which assets to price (the priced assets with an amount, and both assets of an offer or a path payment); and the link **Explain a transaction recorded on testnet a few seconds ago** asks one testnet server for a recent hash, then looks it up like any other. Each is described below, with what the servers see.

## Test it in four steps

1. Open **https://stellaros.org/explain/** (or click **Explainer** in the menu on https://stellaros.org).
2. Under the input box, click **a deposit into a Trustless Work escrow**. You see the escrow's full terms (amount, receiver, every role, the platform fee, each milestone), the token transfer the deposit authorises, and a reminder to check the escrow's contract ID.
3. Click **Circle USDC and XLM on mainnet**, then **Show US dollar values**. Each amount gets a dollar estimate from the Reflector oracle, read from two independent servers that must agree and compared with a second oracle, RedStone.
4. Click **Explain a transaction recorded on testnet a few seconds ago**. The page fetches a real, live testnet transaction by its hash from two independent servers, checks that they agree and that the bytes have that hash, and explains it, with its result and ledger.

To go further, paste a transaction of your own: build one in [Stellar Lab](https://lab.stellar.org) or copy the XDR a wallet or dapp asks you to sign. Choose its network, mainnet or testnet, before you click **Explain**. Nothing is signed or submitted, so this is safe with a real transaction.

| A Trustless Work escrow deposit | US dollar values, two price sources | Account checks |
| --- | --- | --- |
| ![The Explainer on a Trustless Work escrow deposit](docs/screenshots/escrow.png) | ![US dollar values next to the exact amounts, with both price sources](docs/screenshots/usd-values.png) | ![Account checks: the sequence number and what the signers mean](docs/screenshots/account-checks.png) |

## Where Stellar is used

| What | How |
| --- | --- |
| Transactions | Decoded from their exact bytes (XDR) with the Stellar SDK, for mainnet and testnet. The transaction hash shown is the one that gets signed. |
| Smart contracts (Soroban) | Contract calls and their authorisation entries: what each signature approves. |
| [Trustless Work](https://github.com/Trustless-Work/trustless-work-smart-escrow) | Escrow contract calls (single-release and multi-release, versions 1 and 2) are read against Trustless Work's published contract interface. |
| Transaction lookup | A pasted transaction hash is read with `getTransaction` from two public RPC servers per network, run by different operators, and the hash is recomputed from the returned bytes (details below). |
| Account state | Accounts, trustlines and data entries are read with `getLedgerEntries` from the same two servers per network, and shown only when both return the same entries. |
| [Reflector](https://reflector.network/docs) | Prices from Reflector's mainnet oracle contract [`CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN`](https://stellar.expert/explorer/public/contract/CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN), read through public Stellar RPC servers (`simulateTransaction`, read only). |
| [RedStone](https://www.redstone.finance) | A second opinion on each price, from RedStone's mainnet oracle contract [`CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF`](https://stellar.expert/explorer/public/contract/CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF) (listed in the [Stellar docs under oracle providers](https://github.com/stellar/stellar-docs/blob/main/docs/data/oracles/oracle-providers.mdx)), read the same way through the same two servers. |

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
- **US dollar values, if you ask** (mainnet only). A button under "What it does" fetches prices from [Reflector](https://reflector.network/docs), an on-chain price oracle on Stellar, and shows a dollar estimate beside each exact amount, never instead of it. Each price is compared with a second oracle, RedStone, and the exchange rates the transaction fixes are compared with the oracle rate. Details below.

### A transaction by its hash

Paste a 64-character transaction hash instead of the XDR, choose its network and click **Explain**.

- **Two servers, run by different operators,** are asked for it with `getTransaction`: [Lightsail](https://rpc.lightsail.network/) and [Gateway](https://soroban-rpc.mainnet.stellar.gateway.fm) on mainnet, the [Stellar Development Foundation's testnet server](https://soroban-testnet.stellar.org) and [Gateway](https://soroban-rpc.testnet.stellar.gateway.fm) on testnet. They see your IP address and the hash, nothing else.
- **They must agree** on the transaction's bytes, its result and the ledger it was recorded in. If one has it and the other doesn't, or they differ in anything, nothing is explained and the page says why.
- **The hash is checked here.** The page computes the hash of the bytes the servers returned, for the network you chose, and explains them only if it is the hash you pasted (or, for a fee-bump, the hash of the transaction inside it). So even two servers agreeing on the wrong bytes are caught.
- **What you see:** an "Already on the ledger" panel (succeeded or failed, the ledger number and time, what was checked, and a link to look it up on stellar.expert), then the usual explanation of exactly what the transaction does.
- **About 7 days of history.** Public RPC servers keep roughly the last week. An older transaction is reported as not found, never guessed: paste its XDR instead. The link **Explain a transaction recorded on testnet a few seconds ago** always has a fresh one.

### Account checks

A transaction alone does not say whether it will work. One click on **Check the accounts** reads the accounts it touches, as they are now, and adds what it finds to the explanation. It compares amounts with balances for XLM only: a payment of another asset larger than the sender's balance is not flagged.

- **Only when you click.** Your browser then asks the same two servers per network for ledger entries (`getLedgerEntries`): the signing accounts (for a fee-bump, also the account paying the fee), each payment's destination, its trustline and its memo setting, the account a "create account" operation creates, the account that receives a closed account's XLM, and the issuer of every asset the transaction names. They see your IP address, those account IDs and which asset each destination is checked for, so they can tell who is likely paying whom in which asset. They do not see the amounts, the memo or the transaction itself.
- **They must agree.** A result is shown only when both servers return exactly the same entries. They are asked up to three times, because one can be a ledger behind; if they still differ, or one fails, nothing is shown and the explanation stays as it was.
- **What it adds:** the destination does not exist; the destination has no trustline for the asset, or one the issuer has not authorised; the destination asks for a memo and the transaction has none; the issuer can freeze the asset or claw it back; the issuer does not exist; a "create account" for an account that already exists; an account closed into one that does not exist, or into itself.
- **Two lists, one count.** What the Explainer can say once it has the state is in its **Warnings**; what only this step can find (a missing signing account, the sequence number, an unauthorised trustline) is listed under **Account checks**. The verdict counts both and says how many are in the second list: "2 serious warnings (1 from the account checks)".
- **Whose asset it is.** Anyone can issue an asset with any code. On mainnet the tool knows two issuers, Circle's for USDC and EURC: an asset with one of those codes from another issuer, or with a code easily read as one of them (`U5DC`, `3URC`, `USDC2026`: a digit that reads as a letter, or added digits), is flagged as a look-alike (a danger), and every other asset is marked "not verified" (a caution), so an unknown issuer never gets the green verdict. That holds wherever a transaction names the asset: a payment, either side of an exchange offer, a hop of a conversion path, a trustline (also for the shares of a liquidity pool that holds it), a claimable balance, a freeze, an authorisation or a clawback. A test runs one transaction for each of these with a fake USDC and checks that none is "clear". A liquidity pool deposit or withdrawal names its pool only by an ID: when the same transaction also opens the trustline for that pool's shares, the pool's two assets are known and checked; otherwise a caution says they were not read. "Not verified" says only that this tool does not know the issuer; it does not visit or check any issuer's home domain. On testnet it knows no issuers, so every asset there is "not verified". A note says what "not verified" means, and only when such a warning is shown.
- **Operations run in order.** When an earlier operation of the same transaction creates the account, opens the trustline or authorises it, the later one is not reported as failing: a note says "does not exist yet; this transaction creates it". What counts is the last state before each operation: if the transaction then closes that account, removes that trustline or takes the authorisation away again before the payment, the payment is reported as failing. An authorisation counts only when it comes from the asset's issuer. The transaction's own source account, and a fee-bump's fee account, must exist beforehand.
- **Sequence number and timing:** already used, not valid yet (other transactions must go first), or the next one. A transaction that sets a minimum sequence number is checked by its own rule: the account must be at that number or above, and below the transaction's. "Can be submitted now" is about the sequence number and these limits only, not about the other findings (a payment the sender cannot cover is one of those), and is said only when they allow it: not when its time limit has passed, nor when its last ledger has (the servers say which ledger they are at; the lower of the two numbers is used), nor before its start time or first ledger. A start time or first ledger that has already come counts as met. A minimum age or ledger gap for the sequence number is not checked against the ledger, and the page says so.
- **XLM the sender does not have.** An XLM payment, or a new account's starting balance, above what the sending account can send now is a danger. What it can send is its balance less the reserve the network holds back (0.5 XLM for each entry it pays for, two for the account itself) and the XLM its open offers have promised. Earlier payments in the same transaction are added up, and XLM an earlier operation pays in counts. It speaks only when the shortfall is certain. After an operation that can free reserve or cancel offers (a settings, trustline or sponsorship change, for example), it compares with the whole balance; after any other kind (an exchange, a claimable balance, an account closure, a contract call) it says nothing; and it says nothing about a transaction already on the ledger. Not covered: fees, other assets, path payments, offers and contract calls.
- **Who must sign, in numbers.** For each account that signs inside the transaction and exists on the ledger: the weight the transaction needs and the weight of the signatures already attached. The account that only pays a fee-bump's fee gets no such line.
- **What the signers mean.** For each signing account, in sentences: who can pay alone, who can change the signers alone, the fewest signatures needed, and whether one lost key would lock the account. The lost-key check is the vault rules' lockout rule (`packages/policy`, rule C1) run on what the chain shows. The sentences count ordinary keys only: a signer that is a pre-authorised transaction, a hash or a signed payload is named in a caution of its own, which says it is not counted. A payment needs the medium threshold and a signer change the high one, whichever account sends the transaction; the low threshold is needed in addition only from the account that sends it. So the sentences use medium and high, which is what a key can do through any transaction, and never understate who can act alone. When low is the larger, one more sentence says what sending its own transaction needs.
- **An account ID on its own.** Paste a `G…` address to see its balance, sequence number, home domain (its own claim), what it can do to holders of assets it issues, its signers and thresholds, and the same sentences.
- **Limits.** The chain does not say who holds a key or on what device, so the rules about people and devices are not applied. For a transaction already on the ledger, the state is today's, not the state when it was recorded: each finding listed under **Account checks** is then labelled "Today's state:" (the **Warnings** that use this state, the sentences about signers and the "not verified" note are not), the verdict says so unless the transaction is not fully explained, nothing is said about its sequence number, and an account or trustline that it created and then used or paid, and that is gone today, is described in the past ("does not exist on the ledger today; this transaction created it", or "would have created it, but it failed" for a failed transaction). The danger findings are worded as for a transaction not yet sent ("will fail"). Muxed destinations are checked by their base account. Contract (`C…`) destinations are not checked, and contract token balances are not read. For a fee-bump, the account paying the fee is read and listed like the signing accounts, labelled as paying the fee. What earlier operations do for later ones is followed for accounts (created, closed), trustlines (opened, removed) and their authorisation (given, taken away), and for XLM sent by plain payments and new accounts; other effects (any other balance, a signer an earlier operation adds or removes, a trustline limit) are not. A claimable balance that is claimed or clawed back is named only by its ID, so its asset is not checked.

### US dollar values and the price guard

- **Only when you ask.** On the page, a button; in the command, `--prices`. Until then no network request is made for prices. The page's Content Security Policy allows exactly four outside addresses: the two mainnet servers below, which also look up mainnet hashes, and the two testnet servers that look up testnet hashes. The second price source added no address.
- **Two price sources, read from the chain.** Two public Stellar RPC servers run by different operators ([Lightsail](https://rpc.lightsail.network/) and [Gateway](https://soroban-rpc.mainnet.stellar.gateway.fm)) are asked to simulate a read of two oracle contracts on mainnet (`decimals`, `lastprice`, and `price` at a given time): Reflector's [`CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN`](https://stellar.expert/explorer/public/contract/CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN) and RedStone's [`CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF`](https://stellar.expert/explorer/public/contract/CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF). The two are run by different operators with different signing keys; both take their prices from exchanges, so the markets behind them overlap. Nothing is signed or submitted. The servers see your IP address and the asset names, never your transaction.
- **Each source checked on two servers.** A price counts only when both servers return exactly the same price for the same moment. If one server is behind, the other is asked for its price at that same moment, so the server that is behind (or claims to be) decides which of the oracle's real prices is used. To bound that, the two servers' latest prices may be stamped at most 10 minutes apart: about one update of the oracle. Beyond that the price is refused (for Reflector: no dollar values; for RedStone: one source only, with the reason). A price more than 30 minutes old, or stamped more than 5 minutes in the future, is not used.
- **Reflector is required, RedStone is the second opinion.** Dollar values are computed from Reflector's price. If Reflector cannot be read, the servers disagree on it, or its price is too old, there are no dollar values and the reason is given, as before.
- **When the two sources disagree, no dollar value is shown.** If RedStone's price is more than 1% from Reflector's for XLM, or more than 0.5% for USDC or EURC, no value is shown for any asset, and both prices are printed with their times. Why these limits: on 14 December 2026 we measured the two against each other on mainnet for about 100 minutes. XLM was at most 0.29% apart (median 0.10%), USDC at most 0.08% (a steady offset) and EURC at most 0.085%. The two oracles never stamp a price at the same second (Reflector every 5 minutes, RedStone every 5 to 10), so XLM needs room for a few minutes of market movement. The limits are about three times (XLM) and six times (USDC, EURC) the largest difference in that window, which was a calm one: in a fast market they can trip without either oracle being wrong, and then you see both prices instead of a value.
- **When RedStone has no usable price, the value says so.** If RedStone has no price for an asset, its price is more than 30 minutes old, its contract cannot be read, or the two servers disagree about it, the value is shown with "(one source only)" and the reason. RedStone's EURC price is often hours old (3.4 hours when we measured), so EURC is usually a one-source value. RedStone alone never prices anything.
- **Exact assets only.** XLM, and USDC and EURC from Circle's issuing accounts. A token with the same code from another issuer is never priced and never rate-checked, and its name is not sent.
- **Exact arithmetic.** Amounts and prices are integers (bigint); the value is rounded half up to the cent. Prices are shown with their time, and every value is marked as an estimate.

**The price guard: is this exchange rate far from the market?** With prices on, each rate the transaction fixes or bounds between two priced assets is compared with the rate from Reflector's prices:

| Operation | What is compared |
| --- | --- |
| Path payment, strict receive | the most that may be spent (`sendMax`) against the amount delivered |
| Path payment, strict send | the amount sent against the least that must arrive (`destMin`) |
| Sell offer, passive sell offer | one unit sold against the price asked for it. The asset asked for is priced too, though the offer has no amount of it. |
| Buy offer | the price paid against one unit bought. The asset paid with is priced too. |

"Worse" is the share of the value given that does not come back, at oracle prices. More than 5% worse is a caution and more than 25% worse is a danger, both with the code `PRICE_WORSE_THAN_MARKET`; exactly 5% is no finding and exactly 25% is still a caution. The percentage printed in a finding is rounded up to the next hundredth, so a rate just beyond a threshold never prints as the threshold ("25.01% worse", never "25.00% worse", for a danger); when almost nothing comes back it reads "more than 99.99%". An offer more than 5% better than the market for the signer gets a note (`PRICE_BETTER_THAN_MARKET`): it is no risk to the signer, but it may never be taken. These findings are listed with the dollar values and count in the verdict like the account-check findings: the verdict then says, for example, "1 serious warning, from the price check". Without prices the verdict is exactly what it was.

Limits of the guard, all stated in its output where they apply:

- It is an estimate. It compares with an oracle price at the time printed, not with what the exchange offers at the moment of signing, and each finding says so.
- For path payments it looks only at the worst case the transaction allows; the exchange may give a better rate. A limit tighter than the market is no finding: such a payment simply fails.
- The comparison uses Reflector's price. RedStone's role is to stop everything when the two disagree; when an asset has one source only, the finding says so.
- When the two sources disagree, no rate is checked, and every operation that fixes a rate gets a caution (`PRICE_CHECK_NOT_RUN`), so a skipped check never reads as a pass. In a fast market this caution can appear on an honest transaction.
- For a transaction already on the ledger, dollar values use today's prices and no rate is checked: today's price says nothing about the market then.
- An offer's price is compared exactly. In the transaction it is a fraction of two 32-bit integers; the Explainer shows it as a decimal rounded to 20 places (in exponent form such as `9e-8` below 0.000001). The guard recovers the fraction from that decimal: only one fraction with such integers lies within the rounding, and a test checks 400 prices against real transaction bytes. So an offer at exactly 25% worse is a caution even when its price has no finite decimal (1/6, 32/3), and an offer priced at 0.00000009 is compared like any other. No JavaScript number is involved. If a price could ever not be read, the output says that the rate was NOT checked; it is not passed over.
- One of the two servers can still steer the result within limits: it can make the comparison use the oracle's previous price (up to 10 minutes older), and by answering wrongly about RedStone it can turn the second source off, which the output states as "one source only". It cannot invent a price: the other server must return the same one.
- Both assets must be XLM, Circle USDC or Circle EURC. A rate against any other asset is not checked, and the output lists that operation as not checked. Liquidity pool deposits (which carry a price range) and contract calls are not checked.

The code is in `packages/lookup/src/prices.ts`, shared by the page and the command. Tests against fake servers: 14 for reading one oracle (agreement, one server behind, disagreement, wrong decimals, stale price, an unreachable server, look-alike assets, rounding), 22 for the two sources (agreement, a difference beyond the limit, exactly at the limit, RedStone missing, stale, unreadable, or disputed between the servers, a server more than 10 minutes behind, a price stamped in the future) and 47 for the guard (each operation type in both directions at exactly 5% and 25% and one unit beyond, the note, look-alike assets, offer prices below 0.0000001 and without a finite decimal, which prices are asked for, the figures printed, the verdict).

The library (`packages/explainer`) does more when a program passes it account details it has looked up on the network:

- the signature weight each account needs and the weight already signed;
- a warning when a payment to an exchange that requires a memo (SEP-29) has none, or when the destination does not exist or has no trustline for the asset;
- issued assets in Stellar Asset Contract calls that the transaction itself does not name (see above);
- checks against an asset registry the program supplies (look-alikes of known assets, unverified issuers, issuers that can freeze balances or claw them back), for every operation that names an asset (payments, exchange offers, conversion paths, trustlines, liquidity pool shares, claimable balances, authorisations, clawbacks), token contract calls and escrow tokens. Without a registry the output is the same as before.

With account checks (above) the website now supplies the first two, and the issuer's freeze and clawback settings from the issuer's own account. Its asset registry is two entries long (Circle's USDC and EURC on mainnet): look-alikes of those two are flagged, and every other issuer is marked "not verified", which is not a judgement of the asset.

The output is regression-tested against a **golden corpus** of 30 transactions in `packages/explainer/corpus/`. Any change in an explanation fails the tests until it is reviewed.

## Where it fits: Treasury Console

The Explainer is the reading step of a larger product by the same team: **Treasury Console**, a non-custodial approval flow for teams moving stablecoins on Stellar. A team proposes a payment, the Explainer says what the transaction does, approvers sign on their own devices, and the network enforces the vault's signing thresholds. Every step lands in a hash-chained audit log.

Try it: **[stellaros.org/demo/](https://stellaros.org/demo/)**. The whole flow runs in your browser on a simulated network; nothing is sent to a server and no real funds are involved.

Treasury Console existed before both hackathons and is not submitted as new work in either entry. Since 21 December 2026 its source is in this repository under Apache-2.0, published as one snapshot (see "The whole project" above); before that date only the Explainer, the money package and the vault rules (`packages/policy`) were here.

## How to run

**Nothing to install:** the Explainer is live at https://stellaros.org/explain/ and the Treasury Console demo at https://stellaros.org/demo/.

**On your computer** you need Node 22 and git. No environment variables, accounts or keys are needed for anything in this table.

```bash
git clone https://github.com/academiaseul/stellaros
cd stellaros
npm ci
```

| What you want | Command | Then |
| --- | --- | --- |
| The Explainer page | `npm run build && npm run preview` | open http://127.0.0.1:8790 |
| The Explainer as a command | `npx stellaros-explain --help` | see "Command line" below |
| The whole website, with the demo | `npm run start -w @stellaros/site` | open http://127.0.0.1:8850 |
| The API, the console and the signing page | `npm run demo -w @stellaros/api`, and in a second terminal `npm run start -w @stellaros/signer` | open http://127.0.0.1:8788, sign in as `ana@demo.test`; the sign-in link is printed in the first terminal |
| All the checks | `npm run check` | type check and every test, no network |
| A vault and a two-person payment on the real testnet | `npm run e2e-api -w @stellaros/spikes` | it makes throwaway test accounts and prints the transaction hash |

Running the API as a real server does need settings; they are listed, without values, in [apps/api/.env.example](apps/api/.env.example).

### What is real, simulated or unfinished

- **Real:** the Explainer reads real transactions, accounts and prices from public Stellar servers, on mainnet and testnet. The payment engine creates vaults and confirms payments on testnet (transactions under "On testnet: our own transactions" below).
- **Simulated:** the Treasury Console demo in the browser and the local console above use a made-up chain, so their payments are not on any Stellar network. The automated tests use fake servers.
- **Unfinished:** the payment system is testnet only, with no independent security review. There is no hosted service to sign up for, the SDK is not on npm, and signing with a Ledger is not built.

### The Explainer, step by step

```bash
npm run build     # the static site, in apps/explain-web/static-dist/
npm run preview   # serves it at http://127.0.0.1:8790 with the same security headers
```

There is also a small Node server version: `npm start`, then open http://127.0.0.1:8787. In that version your transaction is sent to that local server to be decoded. It has an `/api/explain` endpoint, limited to 30 requests a minute per address.

## Command line (for scripts and AI agents)

The same Explainer as a command, `stellaros-explain`, for a script or an AI agent that is about to sign something and should read it first. It never signs and never submits.

```bash
npm ci
npx stellaros-explain <transaction XDR>                    # offline
npx stellaros-explain 'web+stellar:tx?xdr=...'             # a SEP-7 link, offline
npx stellaros-explain --check-accounts <transaction XDR>   # also reads the accounts it touches
npx stellaros-explain --network mainnet --prices <XDR>     # also US dollar values and the price guard
npx stellaros-explain --network testnet <transaction hash> # looked up on two servers
npx stellaros-explain --network mainnet <account ID>       # looked up on two servers
echo <input> | npx stellaros-explain --json                # input on stdin, JSON out
npx stellaros-explain --json -- "$INPUT"                   # input you do not control: after "--"
```

**Input you do not control.** Put `--` before it, or pipe it in. Everything after `--` is the input and is never read as an option (a lone `-` still means "read stdin"). Without it, an input of `--version` would print the version and exit with code 0, which a script could take for "nothing to flag". Real input never starts with `-`: XDR is base64, a hash is hexadecimal, an account ID starts with `G` and a link with `web+stellar:`. `--help` and `--version` work only on their own; next to anything else they are an error (exit code 3). So exit code 0 without an explanation happens only for `--help` or `--version` given alone.

`--network` is `mainnet` or `testnet`. Without it the command uses testnet; a SEP-7 link carries its own network (mainnet when it names none), and a different `--network` with such a link is refused. Check the "Network" line: the same bytes explained for the wrong network have a different transaction hash.

**Offline unless asked.** Transaction XDR and SEP-7 links are explained on your machine with no network request, unless you add `--check-accounts` or `--prices`. With `--check-accounts`, the two servers see your IP address, the account IDs and which asset each destination is checked for, but not the amounts, the memo or the transaction itself. A transaction hash or an account ID cannot be explained without the network: those are read from the same two public servers per network as the web page, and nothing is shown unless both agree. Tests check that XDR input makes zero requests without those two options.

**`--prices`** (mainnet only; exit code 3 on testnet or with an account ID) reads the two price oracles described under "US dollar values and the price guard" through the two mainnet servers, which see your IP address and the names of the priced assets (those with an amount, and both assets of every offer and path payment), not the amounts, the accounts or the transaction. It prints the dollar value of each amount of a priced asset, both sources' prices with their times, and the price guard's findings. A rate more than 5% worse than the market makes the exit code 1, more than 25% makes it 2, through the same verdict function. If Reflector cannot be read or the servers disagree on it, the exit code is 3. If the two oracles disagree with each other, no value is printed, no rate is checked and `prices.status` is `"sources_disagree"`. An operation that fixes an exchange rate (a path payment or an offer) then gets the caution `PRICE_CHECK_NOT_RUN`, so the exit code is at least 1; otherwise, and for a transaction hash (whose rates are never checked), it is what it would be without `--prices`. A script that relies on the guard must check `prices.guard.ran`.

**Exit codes**, so a script can decide without reading the text:

| Code | Meaning |
| --- | --- |
| 0 | Fully explained, nothing to flag. |
| 1 | Fully explained, with cautions a person should review. |
| 2 | A danger warning, or not fully explained: do not sign. |
| 3 | Could not be done: bad input, or the servers disagree or cannot be reached. Nothing is explained. |

For a transaction, the level behind codes 0 to 2 comes from one function, `verdictFor` in `packages/lookup/src/verdict.ts`, which the web page uses for its coloured verdict line too, so the page and the command cannot disagree. For an account ID it comes from `accountVerdict` in the same file: 0 when the account exists and there is nothing to flag about its signers, 1 when it does not exist or its signers need a closer look. Exit code 0 means "no warning from the checks that were run", not "safe": without `--check-accounts` the command knows nothing about the accounts involved.

**A transaction hash** names a transaction that is already on the ledger, so nothing can be signed any more. The verdict sentence is then worded as a record ("Already on the ledger: it succeeded. ..."), and the exit code keeps its one meaning, "would this have been safe to sign without a closer look?": a recorded account closure is still 2. The exit code does not say whether the transaction succeeded. That is `onLedger.status` in the JSON (`"SUCCESS"` or `"FAILED"`) and the "On the ledger" lines in the text. A transaction that failed is never 0: it carries the caution `TX_FAILED` in `verdict.reasons`, so it is 1, or 2 if it also has a danger warning or is not fully explained.

**JSON output** (`--json`): one object on one line of stdout.

```
{
  "input":   { "kind": "xdr" | "sep7" | "hash" | "account" },
  "network": "mainnet" | "testnet",
  "verdict": { "level": "clear" | "review" | "block",
               "text": "one sentence",
               "reasons": [ { "severity": "danger" | "caution", "code": "ACCOUNT_MERGE", "message": "...", "opIndex": 0 } ] },
  "explanation":     { ... },   // the Explainer's full output; transactions only
  "explanationHash": "...",     // transactions only
  "warnings":        [ ... ],   // the warnings as shown; transactions only
  "onLedger":        { "status": "SUCCESS" | "FAILED", ... },   // only for a hash; also hash, network, matched, resultCode, ledger, closedAt, envelopeXdr, servers
  "accountChecks":   { ... },   // only with --check-accounts: servers, counts, latestLedger, findings, signing (each with its role: "signs", "pays the fee" or "signs and pays the fee")
  "prices":          { ... },   // only with --prices; see below
  "account":         { ... }    // only for an account ID: address, exists, state, facts, servers
}
```

The `prices` object:

```
{
  "servers": [ "...", "..." ],
  "sources": [ { "name": "Reflector", "contract": "C..." }, { "name": "RedStone", "contract": "C..." } ],
  "status":  "ok" | "sources_disagree",
  "assets":  [ { "ticker": "XLM", "status": "two_sources" | "one_source" | "sources_disagree" | "no_price",
                 "toleranceBp": "100",
                 "first":  { "price": "12050000000000", "decimals": 14, "timestamp": "1797276900" },   // Reflector, when it has a price
                 "second": { "price": "12046238", "decimals": 8, "timestamp": "1797277070" },          // RedStone, when usable
                 "secondUnavailable": "why RedStone was not used",                                      // instead of "second"
                 "differenceBp": "3" } ],                                                               // with "second"
  "values":  [ { "where": "Operation 1: sends", "amount": "1000", "asset": { ... }, "ticker": "USDC", "usd": "1000.63", "value": "≈ $1,000.63" } ],
  "guard":   { "ran": true, "notRun": "why not, when ran is false", "compared": [ 0 ], "notCompared": [ ],
               "unreadable": [ ],   // only when an offer price could not be read: that rate was not checked
               "findings": [ { "severity": "danger" | "caution" | "info", "code": "PRICE_WORSE_THAN_MARKET" | "PRICE_BETTER_THAN_MARKET" | "PRICE_CHECK_NOT_RUN", "opIndex": 0, "text": "..." } ] }
}
```

A price is `price / 10^decimals` US dollars at `timestamp` (Unix seconds); `toleranceBp` and `differenceBp` are in hundredths of a percent. `usd` is present only when a value is shown, and `ticker` only for a priced asset. Guard findings of severity `caution` or `danger` are also in `verdict.reasons`.

`opIndex` counts operations from 0 and is present only for a warning about one operation. Amounts, sequence numbers and other large integers are decimal strings, never JSON numbers. With exit code 3 the object is `{ "error": { "code": "USAGE" | "BAD_INPUT" | "LOOKUP_FAILED", "message": "..." } }` and the message is also on stderr.

**Hostile text.** A memo, a data entry or an account's home domain is written by whoever made it. Before anything is printed, control characters, terminal escape sequences, invisible characters, unusual spaces and direction-changing characters are replaced by their codes (Escape is shown as `\u{1b}`, a new line as `\u{a}`), so a transaction cannot recolour the terminal, move the cursor or add a fake "VERDICT" line. In `--json` output they are JSON escapes, so a parser still gets the exact original text in the fields that carry it (a memo, a name, an escrow's title); the sentences written about an escrow already show the codes and shorten long text. Treat all of those strings as untrusted data, not as instructions.

The human-readable output lists the verdict, the warnings with their severity and code, what each operation does, who must sign and, with `--check-accounts`, the findings and what each signing account's signers mean and, with `--prices`, the dollar values, both sources' prices and the price guard's findings. For an escrow call that carries the escrow's terms (creating, funding or changing one) it prints them (title, amount, every role, platform fee, each milestone); for other escrow calls, the one-sentence summary. The authorisation entries are in the `--json` output.

The code is in `packages/cli` (75 tests against fake servers, no network).

## How it is built

| Folder | What it is |
| --- | --- |
| `packages/explainer` | The decoder: XDR in, a structured explanation out. Pure and offline. Built on `@stellar/stellar-sdk`. |
| `packages/money` | Exact amounts as integers and decimal strings. Floating-point numbers are never used for money. |
| `packages/policy` | The vault rules: a checker for multisig signer setups (who can pay, who can change signers, what happens when a key is lost) and a compiler from people and roles to weights and thresholds. Pure, property-tested against brute force. The account checks use its lockout rule. |
| `packages/lookup` | What is read from the network, always from two servers that must agree: a transaction by its hash, and the accounts a transaction touches. Also the price oracles and the price guard, the input parsing, and the verdict that the page and the command line share. |
| `packages/cli` | The `stellaros-explain` command for scripts and AI agents. |
| `packages/sdk` | The TypeScript client for the developer API (see [docs/SDK.md](docs/SDK.md)). |
| `apps/explain-web` | The web page and the optional Node server. Strict Content Security Policy; every value from a transaction is shown as text, never as HTML. |

Checks:

- `npm run check`: TypeScript strict type check plus all tests, including property-based tests with fast-check.
- `npm run build && npm run check:static`: checks what would be published. The page must load exactly the script that was built, pinned by its hash. The Content Security Policy must allow no inline or eval'd code and no framing, with network access only to the four public RPC servers. And no Stellar secret key may appear in the output.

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
- Optional US dollar values from the [Reflector](https://reflector.network/docs) price oracle, cross-checked between two public servers (see above), with a third example on the page: a mainnet payment of Circle USDC and XLM between example accounts, never submitted, to try them.

## Stellar Hacks: Full Orbit

This project is also entered in **Stellar Hacks: Full Orbit** (DoraHacks, sponsored by the Stellar Development Foundation, 14 to 29 December 2026). It is the same project as our Build Your Bridge entry above: everything listed there existed before 14 December and is not part of what we submit for Full Orbit.

**Where the Full Orbit work is.** It is developed on the [`full-orbit`](https://github.com/academiaseul/stellaros/tree/full-orbit) branch and merged from there into `main`, which the live site is built from. Explaining a transaction by its hash was merged into `main` on 14 December 2026 (pull request #6); an item listed below is on the live site once the pull request that carries it is merged into `main`, and on `full-orbit` until then. So `main` is no longer the Build Your Bridge-only state. The state of this project without any Full Orbit work is commit [`53b633c`](https://github.com/academiaseul/stellaros/commit/53b633c); every commit after it was made from 14 December on. Build Your Bridge's own building period runs until 20 December, so this work is inside it too.

**Built during Full Orbit** (from 14 December 2026):

- **Explain a transaction by its hash**, cross-checked between two independent servers per network and verified against the hash computed in the browser (see "A transaction by its hash" above), with an "Already on the ledger" panel and a link to explain a live testnet transaction. For a recorded transaction whose time limit has passed since, the "expired: it will be rejected" danger becomes a note, because it was valid when recorded. Covered by 20 unit tests against a fake server: agreement, disagreement on bytes, result or ledger, a hash that doesn't match, a testnet transaction looked up as mainnet, fee-bumps, servers that fail, and the expiry note.
- **Account checks, cross-checked between the two servers** (see "Account checks" above): destinations, trustlines, memo settings, issuers, the sequence number, signing weights, and what each signing account's signers mean; plus looking up any account by its ID. Covered by 130 unit tests against a fake server: agreement, a retry when one server is a ledger behind, lasting disagreement, a server that returns entries nobody asked for or another account's entry, decoding, each signer sentence, each finding, known and look-alike issuers, a fake USDC and an unknown issuer in every operation that can name an asset, what earlier operations set up for later ones and take away again, time limits and ledger limits, the minimum sequence number, fee-bumps, and that the Explainer turns what was found into its warnings. Ten more tests drive the page against slow servers, so a late answer for an earlier action can never reappear (the Explain button, the account checks, the recent-transaction link), and check the verdict's count against the two lists. In `packages/explainer`, 12 new tests cover the asset checks for operations other than payments; its golden corpus is unchanged.
- **A command line for scripts and AI agents** (see "Command line" above), started on 14 December 2026: `stellaros-explain` takes transaction XDR, a SEP-7 link, a transaction hash or an account ID and answers with text or JSON and an exit code (0 clear, 1 review, 2 do not sign, 3 could not be done). XDR and SEP-7 links are explained offline. The verdict is one function shared with the web page, and text from a transaction cannot send escape sequences to the terminal. To make that sharing possible, the code that reads from the two servers moved out of the web app into `packages/lookup`; the page's behaviour and its Content Security Policy are unchanged. Covered by 55 unit tests for the command and 13 for the shared verdict and input parsing. For a transaction already on the ledger the verdict is worded as a record, and one that failed is never "clear". Tried for real on 14 December 2026 against the public servers: the testnet account-closing transaction in the table below (exit code 2, `ACCOUNT_MERGE`), and Circle's USDC issuing account on mainnet (exit code 0; four signers of weight 1, two needed).

- **A second price source and a price guard** (see "US dollar values and the price guard" above), on 14 December 2026. The Reflector prices from Build Your Bridge are now compared with RedStone's oracle, read through the same two servers under the same two-server rule: no dollar value when the two oracles disagree, and a plain "one source only" when RedStone has no usable price. The exchange rates a transaction fixes (path payments, offers) are compared with the oracle rate and count in the shared verdict: more than 5% worse is a caution, more than 25% a danger. The command has a new `--prices` option with a `prices` object in its JSON. The price code moved from the web app into `packages/lookup` so the page and the command share it; the Content Security Policy is byte for byte the same. Covered by 89 new tests against fake servers: 22 for the two sources, 47 for the guard and the verdict, 15 for the command and 5 that drive the page. Tried for real on 14 December 2026 on mainnet through both servers, with transactions built for the test and never submitted: 1,000 USDC for at least 10 XLM was blocked (exit code 2, "99.88% worse than the market rate"), 1,000 USDC for at least 8,000 XLM was clear (exit code 0), an offer to sell 1,000 XLM at 0.01 USDC each was blocked ("91.71% worse than the market", XLM at $0.1205), an offer to sell USDC at 0.00000009 XLM each was blocked ("more than 99.99% worse"), an offer to buy XLM at 1/3 USDC each was blocked ("63.86% worse"), and RedStone's EURC price was more than 30 minutes old, so EURC was shown as one source only.

- **The project's website and design** (15–21 December 2026). stellaros.org became the StellarOS home page: the logo, a hero with buttons to the demo and the Explainer (replaced on 22 December, see "One brand" below), the Explainer moved to `/explain/`, and the Treasury Console demo at `/demo/`. The home page and the Security page are in English and Spanish; the demo and the Explainer are in English. The Explainer took on the Treasury Console's look (dark theme; Sora and IBM Plex fonts served from the site itself, so the page still loads nothing from outside) and links to the source code, the demo and the architecture. The hero's starlight now carries down the page as you scroll. One deploy builds the whole site, and the build fails if Vercel's headers or redirects drift from what was built; the Explainer's Content Security Policy is unchanged apart from allowing its own fonts.

- **API keys for systems** (21 December 2026; see [docs/API_KEYS.md](docs/API_KEYS.md)), the first step of the developer API in the roadmap. A program can propose payments and read proposals, vaults and the audit log for one organisation, optionally limited to some vaults; people still approve on their own devices. A key can never sign, reject or cancel a round, change signers or vaults, manage members or keys, or reach another organisation: a route accepts a key only if it names a scope for it, and every other route refuses. Only a hash of the key is stored, the key is shown once, it is revoked at once, it stops when its creator is no longer an owner or admin, and it is limited to 120 requests a minute. Proposals made with a key are in the audit log under the key's prefix (`apikey:<prefix>`) and the person it acts for. Covered by 21 tests over HTTP against the production wiring. Nine of them come from an independent review of this change on 21 December; every finding it confirmed is fixed and has a test. It builds on the API that existed before 14 December (the payment flow and its idempotency keys); the keys, their routes, the migration and the tests are new.
- **API reference built from the server's own routes** (21 December 2026; [docs/API.md](docs/API.md), [docs/openapi.json](docs/openapi.json)), the second step of the developer API. Paths, methods and request checks are read from the routes as the server registers them, and every server answers `GET /v1/openapi.json` with the OpenAPI 3.1 description of its own routes. What each route is for, who may call it and which errors it answers with is written next to the code; tests fail if a route is undocumented, a documented route does not exist, an error code in the source is missing from the reference, or the committed files differ from what the code produces. Errors were made consistent on the way: one code has one HTTP status, a malformed id answers `400 BAD_REQUEST` on every route (before, some routes failed in the database and answered 500), an unknown or malformed address answers in the same `{ "error": { "code", "message" } }` shape as everything else, a body that is not JSON answers `415 UNSUPPORTED_MEDIA_TYPE`, and adding a vault twice answers `409 ALREADY_IMPORTED`. An independent review of the reference against the code found 23 points (wording that said more than the code does, answer fields left out, small gaps in the error handling); all are fixed. Covered by 12 tests.
- **Signed webhooks** (21 December 2026; see [docs/WEBHOOKS.md](docs/WEBHOOKS.md)), the third step of the developer API. An organisation's owner or admin registers an https address, and the server calls it when a payment is proposed, signed, submitted, confirmed, failed, rejected, cancelled or expired. Events are read from the audit log, so each one names the audit record it came from, and they carry only ids, states, the transaction hash and failure codes: no amounts, destinations, memos, names or emails. Every request is signed with HMAC-SHA256 using a secret that belongs to that address, is shown once and is never stored (it is derived from one server setting, which signs notices only and can sign no transaction). The server sends only to public https host names: it checks where the name points, refuses private and internal addresses, connects to the address it checked and follows no redirects. A failed delivery is retried up to 8 times over about 21 hours and then recorded in the audit log. API keys cannot manage webhooks. They are off unless the server has the signing setting. The console's Developers screen manages them (below). Two independent reviews found 32 points (among them two ways a receiver could have stopped deliveries or the server); all are fixed. Covered by 27 tests.
- **TypeScript SDK** (22 December 2026; see [docs/SDK.md](docs/SDK.md), code in `packages/sdk`), the fourth step of the developer API. With an API key a program proposes payments, reads each proposal with its plain-language explanation, lists vaults and reads the audit log. It refuses an amount given as a JavaScript number, requires an idempotency key on every proposal, sends a request again only when that cannot repeat an effect, never follows a redirect with the key, and never shows the key in an error or a log. It checks the audit log's hash chain on the caller's machine instead of taking the server's word, and can check a later copy against the head of an earlier one. It verifies signed webhooks and returns the typed event. It cannot approve, sign or submit, has no dependencies, and is not on npm yet. The points an independent review confirmed are fixed; two were on the server (a `429` now says how long to wait, and two identical proposals arriving at the same moment both answer with the one proposal). Covered by 44 tests, 14 of which run it against the real server code.
- **Paging** (22 December 2026). The proposals list and the audit log can be read a page at a time: `GET …/proposals?limit=&before=` continues from a proposal, so a payment proposed meanwhile neither shifts nor repeats a page, and `GET …/audit?after=&limit=` returns the records after a sequence number with where the chain ends. Without parameters both answer as before. The reference now documents query parameters, read from the routes like everything else. The SDK gains `payments.all()`, which reads every proposal as you iterate, and its audit check reads a long log 1000 records at a time; given the result of an earlier check it reads only what is new and checks that it continues the history seen before (a replaced or shortened history fails; the earlier records are read again only when asked).
- **Replacing a webhook secret** (22 December 2026; see [docs/WEBHOOKS.md](docs/WEBHOOKS.md#replacing-a-secret)). `POST …/webhooks/{id}/rotate-secret` gives an address a new signing secret without deleting it, for a secret that may have leaked. The change is immediate: every attempt that starts after it, retries included, is signed with the new secret (a request already on its way can still arrive with the old one), and deliveries get no extra attempts. The secret is still never stored; the audit log records who replaced it. It needs an owner's or admin's sign-in less than 15 minutes old, never an API key. Covered by 6 tests.
- **Developers screen in the console** (22 December 2026; `apps/console/src/developers.tsx`). Owners and admins create and revoke API keys (name, what the key can do, optionally some vaults only) and manage webhook addresses (add, choose events, send a test event, see the latest deliveries, replace the secret, delete) without calling the API by hand. A key or a secret is shown once and kept only in the page's memory until the box is closed: not in the address bar or in browser storage. A sign-in older than 15 minutes gets a fresh sign-in link instead. Other roles have no such screen, and the public browser demo does not have it. A headless-browser run against the real server clicks through creating, limiting and revoking a key, the fresh sign-in rule, and adding, testing, replacing the secret of and deleting an address (`npm run e2e:developers -w @stellaros/signer`). It needs a browser, so it is not part of `npm run check` and CI does not run it.
- **Hidden characters on the page** (22 December 2026). Every piece of text the Explainer page shows now goes through the same filter as the command line, in the one place that makes text: a memo, a data entry name or a home domain can no longer put an invisible or direction-reversing character on screen (they appear as codes such as `\u{202e}`), and the raw JSON writes them as `\uXXXX`. The page, the locally served page and the command share one list of characters. Found by a review of a teammate's change.
- **A merge of an account into itself is flagged**, the command's help and README name the `network` field, and the golden corpus gained two examples, `claimClaimableBalance` and `changeTrust` (22 December 2026; by Diego, reviewed before merging).
- **First steps in the API reference** (22 December 2026; [docs/API.md](docs/API.md)): how to start the server locally, where the organisation id comes from, one open payment per vault, the memo limit in bytes, the idempotency key and the payment states. From a teammate's first read as a newcomer.
- **One brand across the website, the demo and the Explainer** (22 December 2026; [docs/BRAND.md](docs/BRAND.md), assets in `brand/`). One drawing of the logo's star, one palette and one header on all three. The home page now opens with "Decide together. Sign apart.", the buttons **Explore the demo** and **View GitHub**, and the five steps of a payment (Propose, Review, Approve, Submit, Verify) above the screenshots; the menu links to the Explainer and to the Developers section. No payment, signing or security code changed.
- **Request bodies are checked as they were sent** (22 December 2026). The server used to convert a value in a JSON body to the type a route asks for before checking it, so `"amount": 250` (a JSON number) was accepted as `"250"`. Now a value of the wrong JSON type answers `400 BAD_REQUEST` and names the field (`body/amount must be a string, not a number`), for a signed-in person and for an API key alike, on every route; an amount is accepted only as a decimal string. Query parameters are still converted, because everything in a URL is text. Covered by 3 tests over HTTP.
- **Hidden characters on the signing page and in the console** (25 December 2026). A payment's memo, an operation's summary, a name or a server message can no longer put an invisible or direction-changing character on the page where people sign, or in the console: they are shown as codes, as the Explainer page and the command already did. One list of characters serves all of them.
- **Four changes by Diego, reviewed before merging** (22 December 2026, merged later that week). Every invisible character in Unicode's own list, and every space that can pass for an ordinary one, is shown as a code. The command prints an escrow's terms with free text in quotes. Asset codes that read like USDC or EURC (`U5DC`, `3URC`, `USDC00`) are a danger. The notes about a recorded transaction say what it did, or would have done if it failed.
- **XLM the sender does not have, and six more examples** (27 December 2026). The account checks flag an XLM payment above what the sender can send; before, it was "clear". Diego found it while checking every sentence of "Account checks" and "Command line" against the code, which also corrected ten sentences, and added six examples to the golden corpus (30 in total). The warning for a bumped sequence number now names the last number that stops being valid.

**Open-sourced, not built, during Full Orbit.** On 21 December 2026 we published the rest of the project (the payment engine, the API, the console, the signing page, the database, the audit log and the browser demo; see "The whole project" above) as a fresh snapshot under Apache-2.0, after a security audit of its code and history. That code existed before 14 December and is not part of what we submit as new work; the release work (the audit, the merge into one repository, the license, `SECURITY.md`, `CONTRIBUTING.md` and the docs) was done during Full Orbit.

**Brought over, not built, during Full Orbit.** On 14 December 2026 we copied `packages/policy` (the vault rules: 330 lines and 29 tests) from the larger private project this Explainer comes from, without its history. It existed before 14 December and is not part of what we submit as new work. We brought it over because the next feature, account checks ("who can sign for this account, and is that setup safe?"), builds on it: the account checks listed above use its lockout rule.

**On testnet: our own transactions** (28 December 2026). The project's automated testnet run (`npm run e2e-api -w @stellaros/spikes`) created a vault with five signers, proposed a payment through the API, collected two approvals, submitted it and confirmed it. The payment engine it exercises existed before 14 December; the hash lookup and account checks that explain it here were built during Full Orbit.

| What | Transaction hash | Result |
| --- | --- | --- |
| The vault is created: one account, five signers, thresholds 4 / 4 / 8 | [`4c149993…2b47bfef`](https://stellar.expert/explorer/testnet/tx/4c1499931b1cf36322c295059c99d2fd29336d2c25d9e9648e663a7c2b47bfef) | succeeded in ledger 6491379; the Explainer flags it with 6 serious warnings, because it sets who can sign for the account |
| A payment of 7.25 XLM from the vault, with two approvers' signatures | [`eabc21a8…867dea7a`](https://stellar.expert/explorer/testnet/tx/eabc21a822acb3184b3e7efd9690e14b7d9be5493c8463a34898caa3867dea7a) | succeeded in ledger 6491380 |

The vault is [`GCFY2FE3…B4J4IAT`](https://stellar.expert/explorer/testnet/account/GCFY2FE3RS3QFWLSB2NFTVZYDRAC2ETAHFRGBNSZSWODBCNJKB4J4IAT). To check it yourself, paste its ID into the Explainer with the network set to testnet: no single key can pay, and a payment needs at least two signatures. Until about 4 January 2027 you can also paste either hash. StellarOS has no contract of its own; the contracts it reads are listed under "Where Stellar is used".

**Evidence: real transactions explained by their hash** (14 December 2026). The servers keep these for about 7 days; stellar.expert keeps them longer.

| Network | Transaction hash | What the page shows |
| --- | --- | --- |
| testnet | [`a19c251b…0be9d9e2`](https://stellar.expert/explorer/testnet/tx/a19c251b9c3e137ebc7a4f623e28f02a74bbaf8c636989f5b9b50d720be9d9e2) | succeeded in ledger 6247269; a contract call (`new_sell_order`) to a contract the Explainer does not know, so it is marked "not fully explained" |
| testnet | [`6d80004c…37a23afb`](https://stellar.expert/explorer/testnet/tx/6d80004ce7f9323782deb8e97a5aed19c70726b03873e083102845a537a23afb) | succeeded in ledger 6247249; closes an account and sends all its XLM to another, flagged as dangerous |
| mainnet | [`db5d3a7d…fe7ff2a1`](https://stellar.expert/explorer/public/tx/db5d3a7ddd95f19ceffd56d212a5788f1a306a156307960293ae8c3dfe7ff2a1) | succeeded in ledger 65993718; cancels an exchange offer for an asset named FAKE |

**AI assistance (both entries).** Most of this code was written by an AI coding assistant (Claude, by Anthropic), directed and reviewed by the team.

## License

[Apache-2.0](LICENSE).
