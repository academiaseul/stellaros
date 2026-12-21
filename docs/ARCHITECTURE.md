# StellarOS system architecture

**Version 1.0, written 2026-10-02, kept up to date with the code since.** Published with the source in December 2026. References such as "Q1" or "Strategy §6.2" point to an internal planning document that is not published; the decisions they record are stated here.

| | |
|---|---|
| Covers | System, data, wallet, identity, infrastructure, API, AI and security architecture (brief §22, Stage 2) |
| Scope | Year 1 in buildable detail, and Years 2–3 as extension points that must not be designed out |
| Name | "StellarOS" is the project name. Package names, domains and passkey relying-party IDs in this document are placeholders: `<domain>`, `@<scope>` |

StellarOS is an independent project. It is not affiliated with, sponsored or endorsed by the Stellar Development Foundation.

Tags: **[P]** Stellar protocol · **[SDF]** run by SDF · **[3P]** third party · **[SOS]** we build it. **SPIKE-n** marks a protocol or vendor behaviour we must prove on testnet before we rely on it (§15).

---

## Contents

1. [Architecture in one page](#1-architecture-in-one-page)
2. [Principles and invariants](#2-principles-and-invariants)
3. [System context and trust zones](#3-system-context-and-trust-zones)
4. [Containers and the monorepo](#4-containers-and-the-monorepo)
5. [Domain model and data architecture](#5-domain-model-and-data-architecture)
6. [The kernel: proposals, pipeline and state machine](#6-the-kernel-proposals-pipeline-and-state-machine)
7. [Wallet architecture: vaults, the policy compiler and sequence lanes](#7-wallet-architecture-vaults-the-policy-compiler-and-sequence-lanes)
8. [Signing architecture](#8-signing-architecture)
9. [Explainer architecture](#9-explainer-architecture)
10. [Identity, authentication and authorisation](#10-identity-authentication-and-authorisation)
11. [Infrastructure: drivers, submission, indexing, notifications](#11-infrastructure-drivers-submission-indexing-notifications)
12. [API architecture](#12-api-architecture)
13. [AI architecture](#13-ai-architecture)
14. [Security architecture](#14-security-architecture)
15. [Testnet spikes before we commit](#15-testnet-spikes-before-we-commit)
16. [Environments, delivery and operations](#16-environments-delivery-and-operations)
17. [Architecture decision records](#17-architecture-decision-records)
18. [Stage 2 CEO loop report](#18-stage-2-ceo-loop-report)

---

## 1. Architecture in one page

StellarOS is a **non-custodial control plane**. It holds the *plan* for moving money: who may propose, who must approve, what the transaction will do, and what happened afterwards. It never holds the *power* to move money. Customer approvers sign on their own devices, and the Stellar network enforces the signing thresholds.

```text
                ┌──────────── PUBLIC EDGE ─────────────────────────────────────────┐
  people ──►    │ console  app.<domain>    signer  sign.<domain>    explain.<domain> │
                │ (Next.js) workflow UI    (static SPA, strict CSP) public Explainer │
                └──────┬────────────────────────┬─────────────────────────┬────────┘
                       │ public REST API only    │ fetch round, return sigs │
  apps/fintechs ──► api.<domain> (Fastify, OpenAPI, versioned) ◄──────────┘
                       │
        ┌──────────────┼──────────────────────────────────────────────────────┐
        │ KERNEL [SOS]  intents → validate → risk → construct → explain →       │
        │               policy → signing rounds → assemble → submit → confirm  │
        │               → audit (hash chain)                                    │
        ├──────────────┬───────────────┬───────────────┬───────────────────────┤
        │ account layer│ wallet registry│ compliance    │ notification engine   │
        │ orgs, roles, │ + policy       │ boundary      │ + signed webhooks     │
        │ payees       │ compiler       │ (screening)   │                       │
        └──────┬───────┴───────┬────────┴───────┬───────┴───────────┬───────────┘
               │ Postgres (system of record)     │ job queue (Postgres-backed)   │
        ┌──────┴─────────────────────────────────┴───────────────────────────────┐
        │ DRIVERS: ChainAccess(≥2 RPC) · HistoryProvider · Submitter(KMS fee key) │
        │ PriceOracle(2) · RiskFeed · ScreeningProvider · LLMProvider · Ramp/Payout│
        └──────┬──────────────────────────────────────────────────────────────────┘
               ▼
        STELLAR NETWORK [P]: customer vaults (multisig G-accounts) — keys held by customers

  COPILOT SANDBOX (separate service): calls the public API with the user's own
  scoped token; read tools + create_proposal only; no route to KMS or the signer.
```

**Seven load-bearing choices** (each is an ADR in §17):

1. **One kernel pipeline.** Every value-moving action, from any client (console, API, CSV or AI), becomes a typed *proposal* and passes the same ten steps.
2. **Approval *is* signing.** An approver's on-chain signature, made on their own device, is the approval. Workflow approvals without a key exist only as an optional pre-check, never instead of a signature.
3. **A separate signing origin.** Signing happens on `sign.<domain>`, a small static app with no third-party scripts that re-decodes every transaction locally before it asks for a signature.
4. **A policy compiler with a checker.** Roles compile to signer weights and thresholds. Before anyone signs a signer change, a checker proves the invariants hold (high stays reachable, in-app keys stay below medium, and so on).
5. **Sequence lanes.** Each vault has an ordered lane of pre-reserved sequence numbers, using `minSeqNum` preconditions, so several proposals can collect signatures at once without colliding (SPIKE-2).
6. **Buy commodity infrastructure behind drivers.** RPC, history, oracles, screening and LLMs are bought; the kernel never imports a vendor SDK directly.
7. **A hash-chained audit log** for every proposal outcome, exportable and independently verifiable.

---

## 2. Principles and invariants

### 2.1 Trust invariants (from strategy §14.1; tests enforce them)

| # | Invariant | How the architecture enforces it |
|---|---|---|
| T1 | No StellarOS key can move customer funds, alone or combined with other StellarOS keys | StellarOS holds no vault signer. The only server keys are the fee-payer, the TTL keeper (Year 2) and SEP-10 `client_domain`, all in KMS. The policy checker rejects any signer set that includes them |
| T2 | A StellarOS compromise alone cannot reach quorum | The checker requires in-app keys' combined weight to stay below both *low* and *medium* on every vault. Every paying quorum therefore includes a Ledger or external-wallet key |
| T3 | Login is not signing | Login credentials (OIDC/SSO, later passkeys) live in the account layer. Signing keys live on devices or the signing origin. No code path converts one into the other |
| T4 | No AI signer; no AI-initiated signer or policy change | The copilot's token carries only `read:*` scopes and `proposals:create` limited to four intent types. `SignerChange` and `PolicyChange` reject any principal that is not a human Admin session with step-up |
| T5 | No upgrade authority over customer contracts | Year 2 policy wallets pin a WASM hash, and the compiler rejects admin rules that StellarOS keys could reach |
| T6 | All value StellarOS governs moves through the pipeline and is audited | The kernel is the only writer of `proposals` and `signing_rounds`. The indexer flags any vault transaction that did not come through a round (`out_of_band`) |
| T7 | Every policy is labelled chain-enforced or workflow-enforced | `enforcement` is a non-nullable column on every policy record and API field |
| T8 | Nothing moves silently | No job, webhook or alert can create a signing round. Only a proposal state transition, triggered by a human or API action, can |

### 2.2 Engineering principles

- **Fail closed.** Every validation, risk or provider mismatch blocks with a typed reason. It never passes with a warning unless the rule is explicitly marked advisory.
- **Deterministic core, probabilistic edge.** Transaction construction, explanation and policy are pure, deterministic functions with golden tests. LLMs sit only at the edge and only produce *intents*.
- **Public APIs only.** First-party clients (console, signer, copilot) use the same versioned API as customers. CI fails on any import of a private route.
- **Chain-neutral interfaces, Stellar implementation (Q3).** `Account`, `Wallet`, `Proposal`, `Policy`, `ChainAccess` and `Explanation` contain no Stellar types in their public shape. Stellar specifics live in `chain-stellar`. We write no second implementation before Month 24.
- **Money is never a float.** Amounts are `bigint` stroops internally (1 XLM = 10,000,000 stroops; 7 decimals for classic assets), decimal strings at the API edge, and `i128` for Soroban. A lint rule bans `number` in money types.
- **Idempotent everything.** Every write carries an idempotency key. Every job is retry-safe. Every webhook carries an event ID.

---

## 3. System context and trust zones

### 3.1 Context

| Actor / system | Interaction |
|---|---|
| Org members (Owner, Admin, Approver, Preparer, Auditor, Developer) | Console; signing origin; email and push |
| Approver devices: Ledger [3P], external wallets via Stellar Wallets Kit [3P], SEP-7 wallets, in-app key | Produce ed25519 signatures over transaction hashes |
| Customer systems (ERP, payout tools) | REST API (read ≈M9, Proposals ≈M12) and signed webhooks (≈M6 for design partners) |
| Stellar network [P] | Via `ChainAccess` (≥2 RPC providers [3P]); Horizon only as a fallback adapter |
| History / indexing [3P → SOS] | Bought at launch (Mercury or Alchemy); own filtered indexer M6–9 |
| Screening, KYB [3P] | Through `ScreeningProvider` and `KybProvider` |
| Price oracles [3P] | Two independent feeds, for display only |
| LLM provider [3P] | No-retention API, behind `LLMProvider` |
| AWS KMS [3P] | Holds the fee-payer key (Ed25519). Signs only fee-bump envelopes |

### 3.2 Trust zones

```text
ZONE 0  Customer devices ......... approver private keys (Ledger, wallets, in-app key on signer origin)
ZONE 1  Public edge .............. console, signer origin, explain site, API gateway (WAF, rate limits)
ZONE 2  Core services ............ api, kernel workers, notification, indexer, compliance — Postgres
ZONE 3  Copilot sandbox .......... LLM orchestration; egress only to the LLM provider and our public API
ZONE 4  Key zone ................. submitter service + KMS fee key (IAM: kms:Sign on one key, nothing else)
```

Rules between zones:

- Zone 3 has **no network path** to Zone 4 or the database. It holds a short-lived, user-scoped API token and nothing else.
- Zone 4 accepts only *fully signed inner transactions* from the kernel queue. It verifies that the inner transaction's signatures meet the source account's threshold (re-read from chain) before wrapping it in a fee-bump. It cannot alter the inner transaction, by protocol design [P].
- Zone 1's signer origin talks only to `api.<domain>` round endpoints. It loads no remote code at runtime: every asset is SRI-pinned and built reproducibly.
- Zone 0 keys never leave Zone 0. The in-app key is a non-extractable WebCrypto Ed25519 key stored in IndexedDB on the signer origin (SPIKE-4), never on the console origin.

---

## 4. Containers and the monorepo

### 4.1 Deployable containers (Year 1)

| Container | Tech | Responsibility | Zone |
|---|---|---|---|
| `console` | Next.js (App Router), TypeScript | Workflow UI split by audience (Inbox, Payments, Payees, Vaults, Reports, Settings) | 1 |
| `signer` | Vite static SPA, no framework runtime beyond Preact | Fetch a signing round → re-decode with `@<scope>/explainer` → show the decoded view → sign via Ledger (WebHID), Wallets Kit, SEP-7 QR or in-app key → return signatures | 1 |
| `explain-web` | Static site + `explainer` API route | Public "paste XDR → explain" tool, rate-limited, no login | 1 |
| `api` | Node 22, Fastify, OpenAPI 3.1 (spec-first) | Auth, REST resources, idempotency, rate limits | 2 |
| `kernel-worker` | Node, the same packages | Pipeline steps, signing rounds, assembly, submission orchestration, confirmation | 2 |
| `notifier` | Node | Rules engine; email, push and webhook delivery with retries | 2 |
| `indexer` | Year 1: polling over `HistoryProvider` + RPC `getEvents`. M6–9: Go service on CDP / Galexie / Token Transfer Processor | Org ledger, out-of-band detection | 2 |
| `submitter` | Node, AWS SDK (KMS) | Fee-bump wrapping and multi-provider submission | 4 |
| `copilot` | Node | LLM orchestration, quarantined extractor, tool calls to the public API | 3 |
| Postgres | AWS RDS (PostgreSQL 16+) | System of record and job queue | 2 |

Hosting default: **AWS** (KMS supports Ed25519 signing), on ECS Fargate and RDS. The region follows Q6 (domicile and data residency); until then, one EU or US region chosen at provisioning. No Redis in Year 1: the queue is Postgres-backed (`graphile-worker`) to keep operations small.

### 4.2 Monorepo layout

```text
stellaros/                        (pnpm workspaces + Turborepo; Node 22 LTS; TypeScript strict)
├─ apps/
│  ├─ console/                    Next.js workflow UI (client of the public API only)
│  ├─ signer/                     signing-origin SPA (no third-party runtime scripts)
│  ├─ explain-web/                public Explainer site
│  ├─ api/                        Fastify server; routes generated from openapi/
│  ├─ kernel-worker/              pipeline jobs
│  ├─ notifier/                   alerts + webhooks
│  ├─ submitter/                  fee-bump + submission (Zone 4)
│  └─ copilot/                    AI sandbox (Zone 3)
├─ packages/
│  ├─ money/                      bigint stroop arithmetic, decimal parsing/formatting (no floats)
│  ├─ domain/                     chain-neutral types: Org, Wallet, Proposal, Intent, Policy, Explanation
│  ├─ kernel/                     pure pipeline steps + proposal state machine
│  ├─ policy/                     policy compiler + signer-setup checker (property-tested)
│  ├─ explainer/                  OPEN SOURCE (Apache-2.0): XDR → Explanation; preflight rules
│  ├─ chain-stellar/              Stellar implementation: builders, decoders, strkeys, ChainAccess adapters
│  ├─ drivers/                    driver interfaces + adapters (rpc-*, history-*, oracle-*, screening-*, llm-*)
│  ├─ assets/                     asset registry logic, SEP-1 fetch, look-alike scoring (rule files open source)
│  ├─ audit/                      hash-chain writer + verifier (verifier open source)
│  ├─ db/                         Kysely schema types + SQL migrations
│  ├─ authz/                      roles, permissions, scopes, step-up checks
│  └─ sdk/                        OPEN SOURCE: generated TypeScript API client
├─ openapi/                       stellaros.v1.yaml (source of truth)
├─ corpus/                        golden transactions (XDR + expected Explanation JSON)
├─ infra/                         IaC (AWS CDK or Terraform), environment configs
└─ docs/                          strategy, architecture, ADRs, runbooks
```

Open-source packages (`explainer`, `assets` rule files, `audit` verifier, `sdk`) must not import closed packages. A CI dependency rule enforces this.

### 4.3 Pinned core dependencies

| Purpose | Choice | Note |
|---|---|---|
| Stellar SDK | `@stellar/stellar-sdk` v17, exact version | Decodes V2 auth credentials (Protocol 27+). Bumps go through the upgrade playbook (§16.4) |
| Ledger | `@ledgerhq/hw-app-str` + WebHID transport | SPIKE-3: what the Stellar app clear-signs |
| Wallet connection | Stellar Wallets Kit, pinned and bundled (never loaded from a CDN) | SPIKE-8: returned envelope integrity |
| DB access | Kysely + plain SQL migrations | Explicit SQL; easy to review |
| Queue | graphile-worker (Postgres) | Transactional enqueue with the state change |
| Validation | Zod schemas generated from OpenAPI | One schema source |
| Auth (login) | OIDC/SSO via a [3P] identity broker; WebAuthn (SimpleWebAuthn) once the domain is final (Q1) | No passkeys before the public domain is final |

---

## 5. Domain model and data architecture

### 5.1 Entities

```text
Person ─1:1─ Account ─1:n─ LoginCredential           (authenticates; never signs)
  │           └─1:n─ SigningKey (public key, device_class: ledger|external|in_app|hardware_other)
  │
  └─n:m (Membership{role})─ Org ─n:1─ Business (KYB-lite)
                             ├─1:n─ Wallet ─1:1─ StellarAccount (G now; C in Year 2)
                             │        ├─ SignerSet (desired, compiled) / ObservedSignerSet (chain)
                             │        └─ SequenceLane
                             ├─1:n─ Payee ─1:n─ PayeeAddress (verified)
                             ├─1:n─ Proposal ─1:n─ ProposalRevision ─1:n─ SigningRound ─1:n─ Signature
                             │                                         └─1:n─ Submission
                             ├─1:n─ ApiKey / AppGrant (scopes)
                             ├─1:n─ AlertRule, WebhookEndpoint
                             └─1:n─ AuditRecord (hash chain, per org)
Asset (global registry, keyed by code+issuer or contract ID) ── referenced by intents and ledger entries
LedgerEntry (org ledger: normalised transfers from the indexer) ── matched to proposal lines
```

### 5.2 Core tables (Postgres)

Abridged. Every table has `id uuid`, `created_at` and `updated_at`. Every org-scoped table has `org_id` with row-level security.

| Table | Key columns | Notes |
|---|---|---|
| `persons` | `display_name`, `email` | PII. Access-controlled, retention-limited, never on-chain |
| `login_credentials` | `person_id`, `kind` (oidc, webauthn), `provider_subject`, `rp_id` | `rp_id` stays empty until the public domain is final |
| `signing_keys` | `person_id`, `public_key` (G… strkey), `device_class`, `label`, `verified_at` | Registered by proving possession with a SEP-53 message signature |
| `orgs` | `name`, `business_id`, `plan`, `jurisdiction_profile` | |
| `businesses` | `legal_name`, `jurisdiction`, `kyb_status`, `kyb_ref` | Holds a KYB reference only, never the documents |
| `memberships` | `person_id`, `org_id`, `role` | Roles: owner, admin, approver, preparer, viewer, developer |
| `wallets` | `org_id`, `kind` (vault_g, policy_c), `purpose` (reserve, operating, ramp_gateway, policy), `address`, `network`, `status` (pending_setup, active, detached), `capabilities jsonb`, `master_weight_zero bool` | Registry record. Detaching deletes this record, not the account |
| `signer_sets` | `wallet_id`, `version`, `weights jsonb`, `thresholds jsonb`, `compiled_from jsonb`, `checker_report jsonb`, `status` (proposed, active, superseded) | The desired state. Compared continuously with the observed state |
| `observed_signers` | `wallet_id`, `ledger`, `signers jsonb`, `thresholds jsonb` | Read from 2 providers. A mismatch with the desired state raises an alert |
| `sequence_lanes` | `wallet_id`, `base_seq bigint`, `next_slot bigint`, `max_open` | See §7.4 |
| `payees` / `payee_addresses` | `label`, `address`, `memo_policy` (required, forbidden, optional), `verified_by`, `verified_via` (out_of_band, sep53, manual), `first_paid_at` | New addresses are never auto-verified |
| `assets` | `code`, `issuer`, `contract_id`, `home_domain`, `sep1_verified_at`, `flags jsonb` (auth_required, revocable, clawback, immutable), `lookalike_of`, `status` (verified, unverified, flagged) | Global table, not org-scoped |
| `proposals` | `org_id`, `wallet_id`, `intent_type`, `origin` (ui, api, csv, ai), `ai_drafted bool`, `created_by_principal`, `idempotency_key`, `state` | Unique on (`org_id`, `idempotency_key`) |
| `proposal_revisions` | `proposal_id`, `rev`, `intent jsonb`, `validation jsonb`, `risk jsonb`, `explanation jsonb`, `explanation_hash`, `policy_result jsonb` | Any edit creates a new revision and voids collected signatures |
| `proposal_lines` | `revision_id`, `line_no`, `payee_address_id`, `asset_id`, `amount_stroops bigint`, `method` (payment, create_account, claimable_balance, path_payment), `memo`, `source_doc_ref` | Batch lines |
| `signing_rounds` | `revision_id`, `tx_xdr`, `tx_hash`, `seq bigint`, `min_seq bigint`, `max_time`, `required` (medium or high), `state` (open, threshold_met, submitted, confirmed, failed, stale, expired, cancelled) | Built from exactly one revision |
| `signatures` | `round_id`, `signing_key_id`, `hint`, `signature`, `weight`, `collected_via`, `verified bool` | Verified server-side against `tx_hash` before it is stored |
| `submissions` | `round_id`, `envelope_xdr` (fee-bump or plain), `provider`, `result_code`, `ledger`, `fee_charged` | |
| `ledger_entries` | `org_id`, `wallet_id`, `ledger`, `tx_hash`, `op_index`, `event_type` (transfer, mint, burn, clawback, fee), `asset_id`, `amount_stroops`, `counterparty`, `memo`, `muxed_id`, `matched_line_id`, `out_of_band bool` | The org ledger |
| `alert_rules`, `webhook_endpoints`, `webhook_deliveries` | | Deliveries carry `event_id`, `attempt` and `status` |
| `compliance_checks` | `subject_type`, `subject_ref`, `provider`, `result`, `list_version`, `checked_at` | Sanctions, geo, KYB |
| `api_keys`, `app_grants` | `prefix`, `hash`, `scopes`, `created_by`, `expires_at`, `ip_allowlist` | Shown once; only the hash is stored |
| `audit_records` | `org_id`, `seq`, `prev_hash`, `hash`, `event_type`, `subject_ref`, `payload jsonb` (pseudonymous), `actor` | Append-only: the database role has no UPDATE or DELETE |

### 5.3 Data rules

- **System of record:** Postgres. The chain is the source of truth for balances and signers. Postgres caches it, marks the ledger number, and re-reads from two providers before any safety decision (§11.2).
- **PII separation:** PII lives only in `persons`, `businesses` and `payees.label`. Audit payloads reference IDs and hashes, so a person's data can be erased without breaking the chain (counsel to confirm, strategy §6.5).
- **Retention:** proposals and audit records are kept for the life of the org plus a configurable period. Explainer pastes on the public site are kept no longer than abuse controls need.
- **Backups:** PITR on RDS, with daily encrypted snapshots in a second region. The audit chain head hash is exported daily so customers can verify their export independently.

---

## 6. The kernel: proposals, pipeline and state machine

### 6.1 Typed intents

```ts
// packages/domain — chain-neutral; amounts are decimal strings at the edge, bigint inside
type AssetRef = { kind: 'native' } | { kind: 'classic'; code: string; issuer: string } | { kind: 'contract'; contractId: string };

type Intent =
  | { type: 'Payment'; walletId: string; payeeAddressId: string; asset: AssetRef; amount: string; memo?: Memo; reference?: string }
  | { type: 'PayoutBatch'; walletId: string; lines: PayoutLine[]; source: 'form' | 'csv' | 'ai'; sourceDocRef?: string }
  | { type: 'StablecoinConvert'; walletId: string; sendAsset: AssetRef; sendMax: string; destAsset: AssetRef; destMin: string; destination: 'self' | { payeeAddressId: string } }
  | { type: 'TrustlineChange'; walletId: string; asset: AssetRef; action: 'add' | 'remove'; limit?: string }
  | { type: 'CreateVault'; fundingWalletId: string; purpose: VaultPurpose; signerPlanId: string; startingBalance: string }   // human Admin only
  | { type: 'SignerChange'; walletId: string; targetSignerSetId: string; emergency?: boolean }                                 // human Admin only, step-up
  | { type: 'FundPolicyWallet'; walletId: string; policyWalletId: string; asset: AssetRef; amount: string }                   // Year 2
  | { type: 'PolicyChange'; policyWalletId: string; change: PolicyChangeSpec };                                                // Year 2, human Admin only
```

Allowed principals by intent: the AI and API keys may create `Payment`, `PayoutBatch`, `StablecoinConvert` and `TrustlineChange` only. `CreateVault`, `SignerChange` and `PolicyChange` require a human Admin console session with step-up (T4).

### 6.2 The ten-step pipeline

| # | Step | Package | Output | Fails closed on |
|---|---|---|---|---|
| 1 | **Intent** | `domain` | Intent + idempotency key + principal | Unknown type; principal not allowed for that type |
| 2 | **Validation** | `kernel`, `chain-stellar` | Normalised intent: strkey types G/M/C, 7-decimal amounts → stroops, assets resolved to the registry, capability flags, destination existence, trustline existence (missing → claimable-balance route or block), SEP-29 `config.memo_required` | Any malformed or unsatisfiable field |
| 3 | **Risk** | `kernel`, `drivers/screening`, `assets` | Risk report: sanctions and geo (fail closed), new or look-alike payee friction, anomaly holds (amount vs payee history), issuer flags, CAP-77 frozen entries, step-up triggers (`set_options`, `account_merge`, SEP-41 `approve`, unknown contract calls) | Sanctions hit; frozen entry; unknown auth-tree node |
| 4 | **Construction** | `chain-stellar/builders` | Unsigned transaction(s): ≤100 ops each, `timeBounds.maxTime`, `minSeqNum` + lane slot (§7.4), `sendMax`/`destMin`, fee bound. Soroban: simulate for footprint and resource fee. Classic and Soroban never mixed | Builder exception; simulation error |
| 5 | **Explanation** | `explainer` | `Explanation` JSON + `explanation_hash` (decoded from the *built XDR*, not from the intent) | Any operation the decoder cannot fully explain → block |
| 6 | **Policy** | `policy`, `kernel` | Required threshold (medium or high), workflow rules (amount bands, payee allow-list) with enforcement labels, second-reviewer requirement for large or AI-drafted batches | A workflow rule violated |
| 7 | **Signing round** | `kernel` | Round open: approvers notified; signer origin serves XDR + explanation hash | Round expiry; revision change |
| 8 | **Assembly** | `kernel` | Fully signed envelope with **exactly** the signatures needed (minimal weight-satisfying subset, ≤20) | A signature fails verification |
| 9 | **Submission and confirmation** | `submitter`, `drivers/chain` | Submitted to ≥2 providers; `getTransaction` final result; ledger number | Inner signatures don't meet the threshold on re-read |
| 10 | **Audit** | `audit` | Hash-chained record for **every** outcome (confirmed, failed, rejected, cancelled, expired, blocked) | Audit write fails → the state transition rolls back |

Explanation (step 5) is computed from the exact transaction bytes that approvers will sign, and the signer origin recomputes it independently (§8.2). This is what makes "explain-before-sign" an architectural guarantee rather than a UI promise.

### 6.3 Proposal state machine

```text
 DRAFT ──submit──► VALIDATING ──ok──► RISK_CHECK ──ok──► BUILT ──► AWAITING_REVIEW
   ▲                   │ fail             │ hold → HELD ──(human release)──┘   │
   │                   ▼                  ▼ block                              │ (optional
   │                BLOCKED            BLOCKED                                 │  second reviewer)
   │edit (new revision; signatures void)                                       ▼
   └────────────────────────────────────────────────────────────────── SIGNING (round open)
                                                                         │      │ reject by any
                                              threshold met              │      ▼ approver → REJECTED
                                                    ▼                    │ expiry → EXPIRED
                                               READY_TO_SUBMIT           │ seq consumed elsewhere → STALE
                                                    ▼                    │        (rebuild → new round)
                                               SUBMITTED ──► CONFIRMED   │
                                                    └──────► FAILED_ONCHAIN (reason; no auto-retry
                                                                            that changes content)
 any non-terminal ──cancel (preparer/admin)──► CANCELLED
```

- Only the kernel moves states, and every transition writes an audit record in the same database transaction.
- `STALE` occurs when the vault's sequence moved out from under the round (an out-of-band transaction, or a later lane slot submitted first). Recovery rebuilds the *same* revision with a new slot. Approvers re-sign, and the screen says why.
- Retrying after `FAILED_ONCHAIN` is a new proposal revision, never a silent resubmission with different content. A fee-bump re-bid of the *same* signed inner transaction is allowed (§11.3).
- `SUBMITTED` can also end without a ledger result, but only on proof from the chain that the transaction can no longer apply: `EXPIRED` when its `max_time` has passed and the vault's sequence number is still unused, `STALE` when another transaction used that sequence number. This covers a submission whose outcome is unknown (§16.6).
- **Testnet pilot:** owners and admins cancel a round only while it is open, from the console. Preparers cannot cancel yet. What runs today is in §16.6.

---

## 7. Wallet architecture: vaults, the policy compiler and sequence lanes

### 7.1 Year 1 wallet = vault (multisig G-account) [P]

Each org has purpose vaults (Reserve, Operating, Ramp Gateway), each a separate G-account. Muxed IDs are used only for reconciliation labels. The Year 2 policy wallets (OpenZeppelin smart accounts, C-addresses) attach under a vault through the same `Wallet` interface with `kind = policy_c`. The kernel branches on **capability flags**, never on `kind`:

```ts
type Capabilities = { canReceiveClassic: boolean; canUseSdex: boolean; canPayFees: boolean; canClaim: boolean; needsTtl: boolean };
```

### 7.2 Vault creation and import

- **Create:** a `CreateVault` proposal from an existing funding vault (or the customer's own external account for their first vault). It is one atomic transaction: `CreateAccount` (the starting balance covers reserve + fee buffer) → `SetOptions`, adding each compiled signer with its weight → `SetOptions` setting thresholds and master weight 0. The new account's keypair is generated **in the signer origin on the Admin's device**, signs once, and is discarded. The server never sees it.
- **Import:** the customer enters an address. We read signers and thresholds from two providers and run the checker on the *observed* set. If it fails, the vault imports as `read_only` with a remediation `SignerChange` proposal. No funds move and no secret is entered. In the testnet pilot (§16.6), signer roles cannot be chosen at import yet: an imported vault passes rule C5 (cold backup) only if its cold-backup key was already given the cold-backup role by a vault created with Create vault.
- **Detach:** delete the registry record and stop indexing. The customer keeps everything.

### 7.3 Policy compiler and signer-setup checker (`packages/policy`)

**Input:** a signer plan, made of people, their registered signing keys with device class, their roles, and the desired quorums (e.g. "any 2 approvers can pay; signer changes need 2 of Owner, Admin, backup + 1").

**Output:** weights, thresholds and a checker report. The checker is a pure function, and the property tests run it on random plans:

| ID | Rule (classic thresholds 0–255, weights 0–255, ≤20 signers) [P] |
|---|---|
| C1 | `high` is reachable by the customer's keys after losing **any one** key |
| C2 | No single key reaches `low` (so no single key can pay, bump sequence or claim) |
| C3 | Σ weight(in-app keys) < `low` ≤ `medium` → every paying quorum includes a non-StellarOS-software key (T2) |
| C4 | Σ weight(approver-role keys) < `high` (approvers can't rewrite signers) |
| C5 | At least one `hardware` cold-backup key exists, with weight > 0 |
| C6 | Master weight = 0 on vaults we create; recommended on imports |
| C7 | Only ed25519 signers. `pre-auth`, `hash(x)` and `signed-payload` signers are blocked unless an Owner approves with step-up, and they count as StellarOS-software weight if they originated in our software |
| C8 | No StellarOS-held key appears in the set (fee-payer, TTL keeper, `client_domain`) |
| C9 | Signer count ≤ 20; the change is a single atomic transaction at the vault's current `high` |
| C10 | The resulting thresholds are reachable *and* the current signers can sign this change (no self-lockout mid-change) |
| C11 | Σ weight(customer keys outside StellarOS software) ≥ `high`: with every in-app key lost at once, the team can still pay, change signers and merge without our signing origin (the exit guarantee, decision D8, 2026-11-01). A violation for created and imported vaults. Not applied to the *current* side of C10, so a repair stays possible |

**Found while implementing (2026-10-09, `packages/policy`):**

- **C1 and C4 together require at least two non-approver keys** (owner, admin or cold backup). With only one, "signer changes survive any lost key" and "approvers alone can't change signers" contradict each other. The compiler refuses such teams with a plain-language reason.
- **Cheapest weights are not the right weights.** For the five-person example, the minimal passing weights (all 1; thresholds 2/2/3) would let two approvers plus one admin rewrite the signer set. The compiler therefore tries signer-change policy tiers, strictest first:
  - `two_of_three`: two of owner, admin and backup, plus one more signer (strategy §6.3);
  - `two_heavy`: at least two heavy keys;
  - `one_heavy`: at least one heavy key.

  The chosen tier is shown on the review screen. Large approver pools may only fit the weaker tiers. That is disclosed, never silent.
- **C2 is checked per *person*, not per key.** One person holding two keys must not reach `low`.

C1–C11 run three times: at plan time, at construction time against the **observed** chain state (cross-read from two providers, §11.2), and in the signer origin before an Admin signs a `SignerChange`. The worked example in strategy §6.3 (approvers 2+2, Owner 3, Admin 3, backup 3; thresholds low 4, medium 4, high 8) is the first golden test.

The optional **blocking co-signer** (Q4, after a legal opinion) is a different checker profile with its own rules (strategy §5.9). It is **not built in Year 1**, and SPIKE-1 must prove its threshold arrangement on testnet before any design work starts.

### 7.4 Sequence lanes (SPIKE-2)

**The problem.** A signature covers the transaction hash, and the hash includes the sequence number. With several proposals collecting signatures at once on one vault, whichever submits first changes the account's sequence and can invalidate the others.

**The design.** Each round's transaction sets the precondition `minSeqNum = base` and the sequence number `seq = base + slot`, where `slot` is the next free slot in that vault's **lane** (CAP-21 preconditions [P], Protocol 19). A transaction is valid while `minSeqNum ≤ account.seq < seq`. So:

- **Cancelled or expired earlier slots do not invalidate later ones.** The gap is allowed.
- **Submitting in slot order keeps every open round valid.** The submitter holds a threshold-met round until all lower open slots resolve, are cancelled or expire, up to a configurable wait.
- **Out-of-order or out-of-band submission** (a customer signing elsewhere) moves `account.seq` past some slots. Those rounds become `STALE` and are rebuilt.
- **Lane reset:** when no rounds are open, `base` re-reads the chain sequence.

`max_open` defaults to 5 slots per vault. A treasury team rarely has more parallel payment runs. Batches put up to 100 payments in one round anyway.

**Fallback if SPIKE-2 fails** (wallets, Ledger or providers mishandle preconditions): one open round per vault, plus an "add to the next run" queue. Throughput drops, but correctness doesn't. Year 2 option: customer-owned **channel accounts** (G-accounts with the same signer set, used as the transaction source while the vault is the operation source), which give fully independent sequences at the cost of extra reserves and signer-set synchronisation. That option needs its own ADR.

### 7.5 Fees and reserves

- **Default:** the vault is the transaction source and pays its own fee. The inner fee is set at the current p70 (70th-percentile) fee with a reviewed upper bound shown on the confirm screen.
- **Fee-bump** by the KMS fee key is used **only** (a) to re-bid a stuck, already-signed transaction, and (b) for Year 2 policy wallets. Each use has per-org quotas and a maximum fee. Full sponsorship of vault fees stays off until counsel's memo (strategy §5.5).
- **Fee buffer:** the checker requires `balance ≥ reserve + buffer` (default 2 XLM [Assumption]), so customers can always exit without us.

### 7.6 Year 2 extension points (designed now, built later)

| Extension | Hook already present in Year 1 |
|---|---|
| Policy wallets (OZ smart accounts, C-addresses) | `Wallet.kind`, capability flags, the `FundPolicyWallet`/`PolicyChange` intents in the type union, the `Submitter` relayer path, the `needs_ttl` flag |
| TTL keeper | `jobs` table + `needs_ttl` scanner stub |
| Time-delay recovery contract | `SignerChange.emergency` + review-window fields |
| Governed Wallets API | Wallets are org-scoped resources with API exposure from day 1 |
| Second chain (Q3, ≥M24) | `domain` types are chain-neutral; `chain-stellar` is one implementation of `ChainAccess` / builders / decoder |

---

## 8. Signing architecture

### 8.1 Flow

```text
Approver opens round link (email/push/inbox) ─► sign.<domain>/r/<roundId>
  1. signer SPA fetches {tx_xdr, network_passphrase, explanation, explanation_hash, required_signers}
  2. SPA re-decodes tx_xdr with the bundled open-source explainer → recomputes explanation_hash
       mismatch ─► hard stop "Do not sign" + security alert
  3. SPA shows the decoded view (full addresses, asset+issuer, memo, fee bound, expiry,
     flags, enforcement labels); AI text, if any, shown below and labelled
  4. approver chooses a device the SPA knows is a signer on this vault:
       Ledger (WebHID)  → device screen shows operations independently (clear-sign, SPIKE-3)
       Wallets Kit      → wallet's own confirm screen; returned envelope checked (SPIKE-8)
       SEP-7 QR/link    → web+stellar:tx?xdr=…  (callback to our round endpoint)
       In-app key       → WebCrypto Ed25519 non-extractable key on this origin (SPIKE-4)
  5. SPA extracts ONLY the decorated signature for the expected public key, verifies it
     over tx_hash locally, then POSTs it to api /rounds/<id>/signatures
  6. API re-verifies (ed25519 over tx_hash, key is a current signer, weight) and stores it
```

In the testnet pilot, the approver opens the signing page from the console with a **signing ticket** in the URL fragment. The ticket is short-lived, works for one round, dies when its console session ends, and allows one signature or rejection (§16.6).

The same signing page also registers approvers' keys, with a one-time **registration link** from the console (§10.2, ADR 023). It is a static site on its own permanent address, a subdomain of academiaseul.com (for example `https://sign.academiaseul.com`), published from the `signer-site` branch with a strict CSP. The API address is built into the page and is the only address it may talk to (§16.6).

### 8.2 Why a separate origin

- The console is a large Next.js app with many dependencies. The signer is small, audited, built reproducibly, served with `Content-Security-Policy: default-src 'self'; script-src 'self' 'sha256-…'`, SRI on every asset, and **no third-party runtime scripts**. Wallets Kit is bundled at a pinned version.
- An XSS bug in the console cannot reach the signer's keys or alter its decoded view.
- The signer bundle's hash is published with each release. Security-conscious customers can pin it and compare (strategy §9.7).
- **Honest limit:** a fully compromised *release* of the signer could lie on screen. That is why T2 requires a Ledger or external-wallet key in every paying quorum: those devices show the transaction independently of our code.

### 8.3 Signature assembly

The assembler chooses the **minimal** subset of collected, verified signatures whose weights meet the required threshold for every account that needs authorising. Normally that is the vault alone. With channel accounts (Year 2), it is several accounts. It attaches exactly that subset (≤20), because Stellar rejects transactions with unused signatures (`txBAD_AUTH_EXTRA`) [P]. Leftover signatures stay in the database, flagged `unused`.

### 8.4 Soroban auth (Year 2)

Policy-wallet rounds sign **authorisation entries**, not envelopes. These are signed with V2 address-bound credentials and a `signatureExpirationLedger`. The signer shows the full invocation tree, blocks unknown contract calls, and the kernel re-simulates immediately before submission. If any signed field would change, the round is voided (strategy §8.3).

---

## 9. Explainer architecture

The Explainer is the product's core IP and is **open source** (Q9 default). It must work with no network access, given XDR plus optional context.

```ts
explain(input: { xdr: string; network: 'mainnet' | 'testnet' | 'local'; context?: ExplainContext }): Explanation

type ExplainContext = {            // optional, fetched by the caller (server or SPA)
  sourceAccounts?: AccountSnapshot[];   // signers, thresholds, flags, sequence
  assets?: AssetSnapshot[];             // issuer flags, home domain, verification, look-alike score
  destinations?: DestinationSnapshot[]; // exists?, trustlines, memo_required, is contract?
  payeeBook?: PayeeMatch[];             // org's verified payees (server side only)
  simulation?: SorobanSimResult;        // advisory
};

type Explanation = {
  version: string; txHash: string; network: string;
  envelope: { kind: 'tx' | 'feeBump'; source: string; fee: { max: string; asset: 'XLM' }; seq: string;
              preconditions: { minTime?: string; maxTime?: string; minSeqNum?: string } };
  operations: OpExplanation[];         // one per op, plain-language + structured fields
  thresholds: { account: string; required: 'low' | 'medium' | 'high'; weightNeeded: number }[];
  warnings: Warning[];                 // typed codes, severity, never hidden by AI text
  enforcement: { rule: string; enforcedBy: 'chain' | 'workflow' }[];
  completeness: 'full' | 'partial';    // partial ⇒ the kernel blocks signing
};
```

- **Classic decoder:** one renderer per operation type (payment, path payments, create account, change trust, claimable balance create/claim, set options, account merge, manage data, offers, liquidity pool ops, clawback, set trustline flags, bump sequence, and so on). Unknown or unsupported operations produce `completeness: partial`.
- **Preflight rules** are a versioned rule file (`assets` rules are open source): missing trustline, SEP-29 memo missing, destination is a C-address for a classic payment, issuer clawback or revocable flags, look-alike asset, high-threshold operation, master weight change, `account_merge` destination not in the payee book, and others. Each rule has a stable code, documented in public.
- **Soroban:** decode `InvokeHostFunction` and its auth entries into a call tree. Simulation results are attached as advisory, labelled "simulation can report success for transactions that then fail" (strategy §8.3).
- **Corpus:** `corpus/` holds real mainnet and testnet transactions with expected `Explanation` JSON. It runs on every change and every SDK bump. Every failed public paste becomes a corpus case. Fuzzing covers malformed XDR.
- **Deployments:** (a) a library in kernel step 5, (b) the same library bundled into the signer SPA, (c) the public `explain.<domain>` site and rate-limited endpoint. That last one is the SCF round-46 deliverable, under whichever name Q1 yields.

---

## 10. Identity, authentication and authorisation

### 10.1 Principals

| Principal | Authenticates with | Can |
|---|---|---|
| Human session | OIDC/SSO now; passkey (WebAuthn, `rp_id = <final domain>`) after Q1 resolves | Act within membership role. Step-up (fresh re-auth ≤5 min) for approvals, admin actions, signer/payee changes |
| API key | `Authorization: Bearer sos_live_…` / `sos_test_…` (hashed at rest; IP allowlist optional) | Scopes ≤ creator's role; never approve or sign |
| OAuth app grant (Year 2–3) | OAuth 2.0 auth code + PKCE | Granted scopes on named wallets, revocable |
| Copilot | Short-lived token minted per user session, scopes ∩ user role ∩ copilot allowlist | Read tools + `proposals:create` for 4 intent types |
| Signing key | ed25519 over a transaction hash | On-chain authorisation only; never authenticates to our API |

### 10.2 Authorisation model

- **RBAC + scopes:** a permission is `resource:action`. Roles are bundles of permissions. Effective permission = role ∩ token scopes ∩ org feature toggles ∩ jurisdiction toggles (compliance boundary).
- **Enforcement points:** the API route guard (`authz` package), Postgres row-level security keyed on `org_id`, and kernel guards per intent type (§6.1).
- **Separation of duties defaults:** a proposal's creator cannot be one of its counted approvers (configurable for Starter orgs). AI-drafted proposals don't count the prompting member's approval (strategy §8.1).
- **Signing-key registration (ADR 023):** a person proves possession with a SEP-53 signed message on the signer origin. In the pilot they arrive there with a one-time registration link from the console: it needs a sign-in less than 15 minutes old, lasts 15 minutes, works once, dies with the console session, and can only register a key (a payment signing ticket cannot, and the link is refused everywhere else). The signing page builds the registration message itself (v2: network, person id, key, device class, nonce, expiry; no personal data), and the server derives the device class from the registration method, never from a class typed by a person. The only exception is the pilot's "declared hardware" tick (behind `PILOT_ALLOW_DECLARED_HARDWARE`): that is the person's word, stored as declared and NOT verified, and shown in red everywhere. The key is then usable in signer plans. Registering a key changes nothing on the network (only a signer change on the network, such as a vault setup or an executed `SignerChange`, makes a key a vault signer); it lets the person sign, in Treasury Console, for any vault that lists the key as a signer, now or later (a vault the org imported may already list it). A key belongs to one person: registering someone else's key is refused (`KEY_TAKEN`). Each new key gets an audit record, with the signed message and the proof, in every org the person belongs to, and an email alert to the person and to the owners and admins of those orgs (§16.6). Adding an owner, admin or approver to an org also needs a sign-in less than 15 minutes old, so an old owner or admin cookie cannot add a look-alike person and register a key for them.

### 10.3 Verification

KYB-lite runs through `KybProvider` at org activation for mainnet. Anchors keep KYC (SEP-12). We store only status references. SEP-10 web auth for the Ramp Gateway vault reuses signing rounds: the challenge transaction is decoded by the Explainer and must match the sign-in shape (sequence 0, `manage_data` operations only, the anchor's published `SIGNING_KEY`) before it can be signed.

---

## 11. Infrastructure: drivers, submission, indexing, notifications

### 11.1 Driver interfaces (`packages/drivers`)

```ts
interface ChainAccess {                       // implemented by rpc-<provider> adapters + a quorum wrapper
  latestLedger(): Promise<{ sequence: number; closedAt: string }>;
  getAccount(address: string, opts?: { minLedger?: number }): Promise<AccountSnapshot>;
  getLedgerEntries(keys: string[], opts?: { minLedger?: number }): Promise<LedgerEntry[]>;
  simulate(txXdr: string): Promise<SorobanSimResult>;
  submit(envelopeXdr: string): Promise<SubmitResult>;
  getTransaction(hash: string): Promise<TxResult | 'NOT_FOUND'>;
  getEvents(filter: EventFilter, cursor?: string): Promise<EventsPage>;
}
interface HistoryProvider { transfers(address: string, from: Cursor): AsyncIterable<NormalisedTransfer> }
interface Submitter       { submit(signedInnerXdr: string, opts: { feeBumpMax?: bigint; orgId: string }): Promise<SubmissionReceipt> }
interface PriceOracle     { price(asset: AssetRef, quote: 'USD'): Promise<{ price: string; source: string; at: string }> }
interface ScreeningProvider { screenAddress(a: string): Promise<ScreenResult>; screenEntity(e: EntityRef): Promise<ScreenResult> }
interface KybProvider     { start(b: BusinessInput): Promise<KybRef>; status(ref: KybRef): Promise<KybStatus> }
interface LLMProvider     { complete(req: LlmRequest): Promise<LlmResponse> }   // no-retention terms required
interface RiskFeed        { assess(xdr: string): Promise<RiskVerdict | 'UNSUPPORTED'> }
```

Every driver has a contract-test suite. Before GA, each needs two adapters or a documented fallback (strategy §7.8).

### 11.2 Cross-checked safety reads

`QuorumChainAccess` wraps two providers. Safety-relevant reads (signers, thresholds, flags, trustlines, `memo_required`, CAP-77 frozen status, sequence) are read from **both** providers at a pinned `minLedger`. A mismatch triggers one re-read, then **fail closed** and page on-call. Non-safety reads (balances for display) use the healthiest provider. Health scoring: `getHealth`, ledger lag vs peers, `oldestLedger` retention.

### 11.3 Submission

The kernel enqueues the fully signed inner transaction. The `submitter` (Zone 4) then:

1. re-reads the source account and confirms the signatures meet the threshold;
2. submits the inner transaction as-is (the vault pays its own fee);
3. if it isn't included within N ledgers and fees rose, wraps it in a **fee-bump** signed by the KMS key (within the org's quota and max fee) and re-submits;
4. sends to ≥2 providers in parallel (the sequence number guarantees at-most-once application) and polls `getTransaction` until final.

The KMS IAM policy allows `kms:Sign` on the fee-payer key only, from the submitter's task role only.

**Unknown outcomes.** A submit call can fail after the transaction reached the network. The kernel then does not submit again: it records the attempt with the status `unknown` and resolves it by the transaction hash, which is fixed before submission. The testnet pilot does this today, without the fee-bump and multi-provider steps (§16.6).

### 11.4 Indexing

- **M0–6:** a `HistoryProvider` adapter (Mercury or Alchemy) for backfill, plus RPC `getEvents` polling for recent activity on customer vaults only. Normalised into `ledger_entries`.
- **M6–9:** a Go `indexer` on SDF's open-source CDP stack. It reads Galexie-exported ledger metadata (the AWS Open Data public copy, or our own), runs the Token Transfer Processor over CAP-67 unified events, filters to customer addresses, and writes the same `ledger_entries` table. The switch is a driver swap, gated on matching the bought history for 30 days of reconciliation tests.
- **Reconciliation:** match by `tx_hash` and op index to `signing_rounds` / `proposal_lines`, then by memo and muxed ID for inbound transfers. Unmatched outbound vault transactions are flagged `out_of_band` and raise alerts (T6).

### 11.5 Notifications and webhooks

The rules engine runs over `ledger_entries`, observed signer changes, proposal state changes and compliance results. Delivery goes to email, push and webhooks. Each webhook body carries `id`, `type`, `created`, `data`, with a header signature `t=<ts>,v1=<hmac-sha256>` (an ed25519 option comes later). Delivery is at-least-once, ordered per org, retried with exponential backoff for 72 h, and replayable from the API. **Notifications can never create a signing round (T8).**

### 11.6 Prices and assets

There are two oracle adapters, and a divergence above the per-class threshold raises an alert and marks the value "uncertain". Prices are for display and reporting only. The asset registry refreshes SEP-1 `stellar.toml` for issuers' home domains, issuer flags from chain (cross-read), and look-alike scores (code similarity, unverified issuer, home-domain mismatch).

---

## 12. API architecture

- **Style:** REST + JSON, spec-first (`openapi/stellaros.v1.yaml`), with `/v1` in the path. Clients and the SDK are generated from the spec.
- **Conventions:** amounts are decimal strings. Assets are `{code, issuer}` or `{contractId}`. Addresses carry a `kind` (G, M, C). Every policy field carries `enforcement`. Cursors follow ledger order. Errors are `{ code, message, stellar?: { resultCode, opCodes } }` with stable codes (e.g. `DESTINATION_NO_TRUSTLINE`, `MEMO_REQUIRED_SEP29`, `ASSET_LOOKALIKE`).
- **Idempotency:** the `Idempotency-Key` header is required on every POST. The stored response is replayed for 24 h.
- **Rate limits:** per key and per org, with `429` and `Retry-After`.

| Resource | Endpoints (v1) | Opens |
|---|---|---|
| Orgs, members, roles | `GET /orgs/{id}`, `GET /orgs/{id}/members`, `GET /audit-records` | Internal M1; public read ≈M9 |
| Wallets | `GET /wallets`, `GET /wallets/{id}` (signers, thresholds, capabilities, balances), `POST /wallets/import` (console only until M12) | Read ≈M9 |
| Payees | `GET/POST /payees`, `POST /payees/{id}/addresses` (unverified until out-of-band verification) | Console M3; API ≈M12 |
| Proposals | `POST /proposals` (intent), `GET /proposals/{id}` (state, explanation, round status), `POST /proposals/{id}/cancel` | Console M2; API beta ≈M12 |
| Rounds (signer origin) | `GET /rounds/{id}`, `POST /rounds/{id}/signatures`, `POST /rounds/{id}/reject` | Signer only (human session) |
| Assets | `GET /assets?code=&issuer=`, `GET /assets/{id}` | ≈M9 |
| Events | `GET /events?wallet=&cursor=` (org ledger), `GET /statements` | ≈M9 |
| Webhooks | `POST/GET /webhook-endpoints`, `POST /webhook-endpoints/{id}/replay` | Design partners ≈M6 |
| Explainer | `POST /explain` (public, rate-limited, no auth) | M2–3 |

Not in the API, ever: sign, submit-arbitrary-XDR, raw RPC proxy, or signer/policy changes via API keys.

The testnet pilot also has `POST /v1/rounds/{id}/cancel` (console session; owners and admins). `POST /v1/rounds/{id}/confirm` exists only in development builds; in production the worker confirms rounds (§16.6).

---

## 13. AI architecture

```text
user (console side panel) ──► copilot service (Zone 3)
   ├─ planner LLM: sees user question + typed tool results; may call:
   │    read_balances · read_ledger · read_assets · read_payees · read_proposals · explain_xdr
   │    create_proposal(intent ∈ {Payment, PayoutBatch, StablecoinConvert, TrustlineChange})
   ├─ quarantined extractor LLM (no tools): untrusted text (memos, asset names, CSV, invoices)
   │    → schema-validated fields only (amount, invoice no., claimed payee name)
   └─ all tool calls = public API calls with the user's scoped token (≤ user's role)
```

- **Phasing:** a read-only copilot for design partners at M6–9. Single-payment drafts after M9. Batch drafts from invoices at ≈M12, after evals on real data. No automation in Year 1 (Q10 default).
- **Resolution, not trust:** payees resolve only to payee-book IDs. A name that matches nothing, or matches more than one payee, stops and asks. The model never handles raw addresses from untrusted text.
- **Output hygiene:** no remote images, no links except our own routes, and untrusted fields rendered escaped and tagged.
- **Mandate log:** prompt hash → intent → tool calls → proposal ID → explanation hash → outcome, all written to the audit chain.
- **Evals** (CI-gated): injected memos, look-alike assets, poisoned addresses, encoded instructions, the OWASP Agentic Top-10 scenarios, and accuracy against the indexer. Release gate: zero unflagged unsafe proposals.
- **Kill switch:** an org-level and global copilot toggle. The product works fully without it.
- **EU AI Act Art. 50 labels** are on every AI output. **Requires legal/regulatory analysis before deployment.**

---

## 14. Security architecture

### 14.1 Controls by layer

| Layer | Controls |
|---|---|
| Edge | WAF; HSTS preload; DNSSEC; CAA; registrar lock; separate domains for console, signer and explain; strict CSP + SRI on the signer |
| Identity | SSO/OIDC; step-up for sensitive actions; short sessions; org-wide session revocation; passkeys only after the final domain |
| Application | Spec-validated input; authz guard + RLS; idempotency; typed errors; no `eval`; dependency pinning with lockfile + provenance checks |
| Kernel | Deterministic builders; explanation from bytes; checker C1–C11; cross-read safety data; fail closed |
| Keys | No customer keys server-side. KMS Ed25519 fee key with a single-key IAM policy. TTL and `client_domain` keys in separate KMS keys. All key use logged (CloudTrail) and alerted on anomalies |
| Data | Encryption at rest (RDS/KMS) and in transit (TLS 1.3); RLS by org; PII minimised; audit table append-only |
| AI | Zone 3 isolation; scoped token; quarantine; evals; kill switch |
| Supply chain | Reproducible builds for `signer` and `explainer` with published hashes; signed commits on release branches; SBOM per release; no third-party code on the signer origin at runtime |
| Operations | Two-person rule for production deploys and DB access [Assumption]; break-glass logged; incident kill switch pausing new rounds and webhooks (the exit runbook keeps vaults usable) |

### 14.2 Audit hash chain

`hash_n = SHA-256(hash_{n-1} ‖ canonical_json(record_n))` per org, written in the same database transaction as the state change. Records for one org are written one at a time: the writer locks the org's row before it reads the chain head, so concurrent writers, the very first ones included, get consecutive sequence numbers. The open-source verifier recomputes the chain from an export. The daily head hash is published to the org's Auditor view and emailed to Owners, so a later rewrite of history would be detectable outside our systems. Anchoring head hashes on-chain is optional (Year 2), and would be done with a StellarOS-owned account that holds no customer value.

### 14.3 Threat-to-control traceability

Every threat in strategy §14.3 maps to a test. Examples: the "compromised release" threat ↔ property tests for C3, plus an e2e test that a tampered `explanation_hash` blocks signing. "Poisoned invoice" ↔ eval suite cases. "Lockout" ↔ C1/C10 property tests plus the testnet exit drill. A traceability matrix lives in `docs/security/traceability.md` and is a review gate before the capped beta.

---

## 15. Testnet spikes before we commit

These are protocol and vendor behaviours the design depends on. None is assumed. Each is a time-boxed (≤3 days) testnet experiment with a written result, and each goes in the first sprint.

| Spike | Question | Design depending on it | If it fails |
|---|---|---|---|
| **SPIKE-1** | Does a classic account with `high < medium` behave as the blocking co-signer design needs? | Q4 co-signer (Year 2) | No co-signer via weights; policy wallets only |
| **SPIKE-2** | `minSeqNum` lanes: gap tolerance, ordered submission, behaviour when out-of-band transactions intervene; Ledger and wallets' handling of preconditions | §7.4 parallel rounds | One open round per vault (correct but serial). **2026-10-09: protocol behaviour CONFIRMED on testnet, 7/7 ([result](spikes/SPIKE-2-sequence-lanes.md)). Device and wallet handling still pending SPIKE-3/7; lanes off by default until then** |
| **SPIKE-3** | What the Ledger Stellar app clear-signs: payments, path payments, claimable balances, set options, preconditions, multi-op batches up to 100 | T2 reliance on independent display | Require external-wallet confirm screens; limit batch size per Ledger round |
| **SPIKE-4** | Non-extractable WebCrypto Ed25519 keys in IndexedDB across Chrome, Safari, Firefox and Edge (current versions) | In-app key | In-app key via a vetted JS ed25519 library with encrypted storage, plus lower weight. **2026-10-10: CONFIRMED in Chromium** (non-extractable, survives reload, signatures verify and count; [result](spikes/SPIKE-4-webcrypto-ed25519.md)). Safari, Firefox and mobile pending |
| **SPIKE-5** | Our two RPC candidates: `getEvents` retention, `oldestLedger`, consistency at `minLedger`, error behaviour | §11.2 cross-reads | Change providers |
| **SPIKE-6** | Bought history (Mercury vs Alchemy): completeness against chain for multisig vaults, memo and muxed fields | M0–6 reconciliation | Accelerate own indexer |
| **SPIKE-7** | SEP-7 multisig flow in LOBSTR, Freighter, xBull: partial signing, callback, envelope integrity | Approver device options | Restrict to Ledger + Wallets Kit |
| **SPIKE-8** | Wallets Kit returns: does any wallet alter the transaction (fee, time bounds) or add signatures? | §8.1 step 5 | Block that wallet; extract and verify single signature only (already the design) |

Results are recorded as ADR addenda.

**End-to-end testnet check (2026-10-10), 7/7 confirmed** ([result](spikes/E2E-vault-testnet.md)): atomic vault creation, two-approver payment, approver-only signer change refused by the assembler *and* by the network, the extra-signature rejection (`txBadAuthExtra`), and a heavy-key signer change. **Design consequence:** an under-signed operation fails as `tx_failed: [op_bad_auth]` *after* consuming the fee and sequence number. Pre-submission refusal in the kernel is therefore mandatory, not defence in depth. Protocol 29 is live on testnet now, so the spikes also act as our first upgrade canary.

---

## 16. Environments, delivery and operations

### 16.1 Environments

| Env | Network | Purpose | Keys |
|---|---|---|---|
| `local` | `stellar/quickstart` standalone (Docker) | Dev and CI unit/integration | Throwaway |
| `testnet-sandbox` | Stellar testnet [SDF RPC + Friendbot] | Customer sandbox, nightly e2e, upgrade canary | `sos_test_` API keys; test fee key |
| `staging` | Testnet | Release candidates; security review target | Separate AWS account |
| `mainnet` | Public network via ≥2 paid RPC providers | Production (capped beta from M4–6) | Separate AWS account; KMS fee key |

The network passphrase is pinned per environment in config and asserted at startup. A test-prefixed key used against mainnet is rejected at the API edge.

### 16.2 CI/CD

On every PR: typecheck, lint (including the money/float ban and the private-route import ban), unit tests, property tests (`policy`), golden corpus (`explainer`), OpenAPI diff check, dependency/licence check, and secret scan. Nightly: full testnet e2e (create vault → batch → sign with test keys → submit → index → webhook) and AI evals. Release: reproducible builds for `signer` and `explainer`, hash publication, staged rollout, two-person approval.

### 16.3 Observability

Structured logs with trace IDs (OpenTelemetry), metrics, and alerts covering: provider lag and mismatch, the cross-read failure rate, round age, `STALE` rate, submission success, webhook delivery lag, fee-account balance, indexer lag (target <2 ledgers p95), and KMS sign-call anomalies. A public status page covers API, signer, explain and webhooks.

### 16.4 Protocol-upgrade playbook

Watch CAP/SEP changes and the validator vote schedule → bump the SDK on a branch → run corpus + spikes on testnet → canary the sandbox → release before the mainnet vote. Budget 15–20% of engineering capacity [Assumption]. Protocol 29 (vote reported for 2026-10-01, secondary source) is the first run.

### 16.5 Exit runbook (zero-lockout guarantee)

A public document explains how to sign and submit without StellarOS (Stellar Lab, Refractor, LOBSTR Vault), how to export pending rounds as XDR, and how to remove StellarOS from a vault (detach; there is nothing on-chain to remove because we hold no signer). It is drilled on testnet before the M9 gate.

### 16.6 Testnet pilot: what runs today

The sections above describe the target design. The testnet pilot (`apps/api` on Render's free plan with Neon's free Postgres, ADRs 019 and 020) runs a smaller version. Where they differ, this is what runs. It includes the security fixes made before the pilot is deployed.

- **Signing tickets (console → signing origin).** The console asks for a ticket for one round (`POST /v1/rounds/{id}/ticket`, with the session cookie, from the console origin). It hands the ticket to the signing page in the URL fragment.
  - Only owners, admins and approvers of the round's org get one.
  - A ticket lasts 15 minutes and works only for its own round. It also works only while the console session that issued it is live: logging out, or the session expiring, kills it.
  - It allows one write: a signature or a rejection uses it up. One conditional update takes it, so two parallel requests cannot both write. If the service refuses the write before writing anything (a bad signature, say), the ticket is given back; after any other failure it stays used. Once a signature is stored, the kernel no longer refuses: a problem with the submission that follows (the vault account has vanished, say) comes back as the round's state, so the ticket stays used.
  - Reading the round keeps working until the ticket expires, so the signing page can show the result.
  - Every other route refuses a ticket (`TICKET_SCOPE`), cancel included.
- **Submission, and recovery by hash.** When a round has enough signatures, it moves to `threshold_met` with the signed envelope stored. The kernel then submits it once. The result, the `submissions` row and the round's next state commit together, with the audit record.
  - If the submit call fails or times out, the transaction may or may not have reached the network. The round still moves to `submitted`, with a submission of status `unknown`, and the worker resolves it by the transaction hash. Nothing is ever submitted twice.
  - A hash the network does not know may still land while the transaction's `max_time` allows. So the round ends without a ledger result only after `max_time` plus a 5-minute margin, and only on fresh chain reads:
    - the vault's sequence number is still unused: round `expired`, proposal `EXPIRED`, submission `not_applied`. It never ran, and the network now refuses it;
    - another transaction used the sequence number, or the account is gone: round `stale`, proposal `STALE`, submission `not_found`. An RPC keeps only recent transactions, so check the vault's full history before rebuilding a `STALE` round.
  - A refusal from the network is final only when every RPC provider answered and none took the transaction: then the round becomes `failed` (no fee, no sequence used). If one provider failed while another refused, the failed one may have relayed the transaction, so the outcome is `unknown`. A `txBadSeq` is also treated as `unknown`, because the kernel's own fresh read just before showed the sequence number unused, so the likeliest cause is our own transaction having applied.
  - Every round transition is a guarded update (`UPDATE … WHERE state = <expected>`). A transition that loses a race writes nothing, not even an audit record. The answer to the last signer is always the state actually stored (if the sweep moved the round first, a late answer from the network is dropped).
  - If the vault account no longer exists when the last signature arrives, nothing is submitted: the signature stays stored, the round stays open, and the sweep expires it.
- **Expiry and the sweep.** A worker in `server.ts` runs every 3 seconds, one pass at a time: first the sweep, then confirmation of submitted rounds. Every step is guarded in the database, so a second worker would also be safe.
  - Confirmation polls up to 50 submitted rounds per pass, the least recently checked first (`last_checked_at`). A round that cannot be decided until its time limit therefore cannot keep newer rounds from being polled. An RPC keeps only recent transactions (about a day by default), so a worker outage longer than that can still make a payment that landed end `stale`; check the vault's history before proposing it again.
  - Open rounds past `max_time` expire: round `expired`, proposal `EXPIRED`. A signature that arrives after `max_time` expires the round on the spot.
  - A round left in `threshold_met` for more than 2 minutes was interrupted between "enough signatures" and the submission result (a crash or a restart). The sweep moves it to `submitted` with an `unknown` submission (`INTERRUPTED`), to be resolved by hash as above. It is never submitted again.
- **Cancel.** Owners and admins stop an open round from the console: `POST /v1/rounds/{id}/cancel`, with an optional reason of up to 500 characters. It needs the console session; a signing ticket is refused.
  - The round takes no more signatures and is never submitted; the proposal becomes `CANCELLED`.
  - Signatures already given stay stored as evidence. The transaction itself stays valid on the network until its `max_time`, and the audit record says so (`validUntil`, `signaturesHeld`).
- **Vault setup can be finished after an interruption.** `POST /v1/vault-setup/submit` can be sent again with the same signed transaction; the signing page offers "Try again" after an error, without signing again.
  - It first looks the setup transaction up by its hash. If it already applied (its answer was lost, the wait ran out, or the import after it failed), it goes straight to the import instead of sending it again, which the network would refuse.
  - A refusal is also checked against the hash before it is reported, and a failed submit call is waited for by hash. While the network has not decided, the answer is `409 SETUP_PENDING`: try again.
  - The import checks that the account really is set up as planned (master key weight 0, the planned thresholds, exactly the planned signers and weights) before it marks the setup complete. One provider's "success" is not enough.
- **Development-only confirm route.** `POST /v1/rounds/{id}/confirm` is registered only with development auth (tests and local demos), because it checks no organisation. In production, the worker confirms rounds.
- **Signing-key registration (ADR 023).** Approvers register their own keys on the signing page with a one-time registration link from the console. The logic is in `apps/api/src/key-registration.ts`.
  - **Asking for a link.** The console's Team page calls `POST /v1/orgs/{orgId}/key-registration/ticket`, with the session cookie, from the console origin, and with no `Authorization` header (`TICKET_SCOPE`). It needs:
    - a sign-in less than 15 minutes old: otherwise `403 STEP_UP_REQUIRED`, and the console emails a fresh sign-in link;
    - the owner, admin or approver role;
    - fewer than 5 links in the last hour (`429 RATE_LIMITED`) and fewer than 5 keys (`409 KEY_LIMIT`) for the person.
  - **Adding a member who can hold a key** (`POST /v1/orgs/{orgId}/members` with role owner, admin or approver) needs the same fresh sign-in (`403 STEP_UP_REQUIRED`; the console emails a fresh sign-in link). Otherwise an old owner or admin cookie could add a look-alike person with the thief's own email, sign in as them and register a key. Preparers and viewers can be added without it.
  - **The link** lasts 15 minutes, works once, and dies when the console session that asked for it ends (logout or expiry). The console opens the signing page with it in the URL fragment (`#register=…`).
  - **On the signing page.** It reads whose account this is (`GET /v1/key-registration`) and shows the name, email, org, network, the link's expiry and the person's existing key codes. The person chooses the in-app key, Freighter, or another wallet (paste the public address, then the signature). The page builds the registration message itself, has the key sign it (SEP-53), checks the signature locally, and only then posts it (`POST /v1/key-registration`). Anything that looks like a secret key (`S…`) is cleared at once and refused by the server (`400 SECRET_KEY`, never echoed).
  - **The message (v2).** First line exactly `Treasury Console signing-key registration v2`, then one field per line: `network:`, `person:` (the person's id), `key:`, `device:` (`in_app`, `external_wallet` or `hardware_other`), `nonce:` (32 hex characters, stored with the link) and `expires:` (the link's expiry). No email or other personal data, and no codename: wallets show this text. The development message (v1) now begins `Treasury Console key registration (development)`; only the development route, the local demos and the public demo use it.
  - **Saving, in one transaction.** The server locks the link and checks it again, derives the device class from the method (`in_app`, or `external_wallet` for Freighter and pasted keys, or `hardware_other` marked declared when the person ticks declared hardware and the switch is on; a device class in the body is never accepted), rebuilds the v2 message from stored values, verifies the proof, stores the key with its message and proof, uses the link up, and writes `signing_key.registered` in every org the person belongs to, in org-id order. It takes the person's row lock before reading their orgs, and adding a member takes the same lock, so a key registered while the person joins another org is recorded in that org's log either way. The record holds the public key, the device class, whether hardware was only declared, how the key was registered, the signed message and the proof, so anyone can re-check the proof from an audit export.
    - A new key: `201`. The same person's key again: `200 already_registered`, no record, and the link is used. The answer is `{ status, publicKey, code, deviceClass, declared, alertsEmailed }`; `alertsEmailed` is true only for a new key on a server whose mailer really sends email.
    - Someone else's key: `409 KEY_TAKEN`; a wrong proof: `400 BAD_PROOF`. Both roll back, and the link stays usable.
  - **Scope, both ways.** A registration link is refused on every other route; a payment signing ticket cannot register a key (each lives in its own table). Neither can sign anything (invariant 3).
  - **Alerts.** After the commit, a new key triggers an email to the person and to every owner and admin of their orgs (one per address; each admin's email names only the orgs that admin runs). It gives the key code, the type, the time and the person's name with their email address (a display name is chosen by whoever added the person and need not be unique); it has no link, token or full key. A failed email is logged and does not undo the registration. Alerts are best-effort: the signing page says an alert "is being sent" only when the answer's `alertsEmailed` is true, and never that it arrived. With the log mailer (`ALLOW_LOG_MAILER=1`, before Resend is set up) no email is sent at all: sign-in links and alerts are printed in full to the server log, and the registration answers `alertsEmailed: false`; the signing page then says that this server does not send email alerts yet and asks the person to tell their owners and admins themselves. For a key that was already registered, the page mentions no alert (none is sent). The alert says what registering does: it changes nothing on the network, and it lets the person sign, in Treasury Console, for any vault that lists the key as a signer, now or later (a vault the org imported may already list it).
  - **Key codes.** A key's code is its first 8 and last 8 characters in groups of 4 (`GABC DEFG … WXYZ 2345`). The signing page shows the new code large; the console's Team page lists each key's code, type, date and a "new" flag for 24 hours; Create vault shows each signer's name and email and asks the admin to phone each signer, compare codes and ask what kind of key each is (decided 2026-11-02); the signing page's vault-setup screen lists each signer of the plan with name, type and code and marks "this is the key on this device". The phone call is a written step, not enforced by the software (Option B, before real money).
  - **The setup transaction is checked against the plan on the signing page** (`apps/signer/src/setup-check.ts`, unit-tested; invariant 5). The plan the setup screen lists comes from the server, so before anything is signed the page decodes the setup transaction and requires: every operation is a set-options on the new account; each signer operation adds one ordinary account key (no pre-authorised transaction, hash or signed-payload signer) and sets nothing else; the last operation sets the temporary key's weight to 0 and the plan's thresholds and nothing else (no flags, home domain or inflation destination); and the keys and weights added are exactly the plan's (none missing, extra or added twice). The plan's thresholds come from the same server, so matching them proves nothing alone: the page also checks the vault's safety rules on the device for those thresholds and weights (the checker's C0–C5, C8, C9 and C11, with the plan's roles, device types and key holders; a unit test checks that it agrees with `checkSignerConfig` on random setups), before it shows the plan and again before signing. The rules on the setup screen are worked out on the page from the plan's numbers, not taken from the server's description. One device type is known on the page for certain: the in-app key it keeps is an in-app key (honest servers always record it as one), so a plan that lists that key as another type is refused. The page also stops when the build answer's network (tied to the signed bytes by their network passphrase) is not the network the first screen showed. On any difference or broken rule it stops with "Nothing was signed". The review screen then lists the keys decoded from the transaction itself, each with the plan's name and type and the code computed on the page, so the codes checked with each owner are those of the keys actually signed, and it shows the network the transaction is signed for. What stays the server's word: each key's holder, role and device type (apart from the page's own in-app key), and the exact thresholds and weights as long as they keep the rules: the page checks the minimum rules, not the compiler's exact choice, so a plan and transaction that both lower the signer-change threshold but keep every rule pass. A key that a hacked server puts in the plan itself (for example under a member's name) shows its own code, which the phone check of key codes catches. Since 2026-11-02 the written phone step also covers each key's type (its owner says what kind of key it is) and each role (the admin checks that the roles on the signing page are the ones meant), so a genuine key listed with the wrong type or role is caught when the step is done. Thresholds or weights lowered within the rules still pass: before design partners, the signing page will recompute the plan with the policy compiler and require exactly that result (decided 2026-11-02, not built yet).
  - **Development route.** `POST /v1/signing-keys` (session cookie or development header, with a self-declared device class and signer role) exists only with development auth: tests, the local demos and the spikes (D4). It goes through the same `recordSigningKey`, so it also answers `KEY_TAKEN` and writes the audit records. The public demo keeps its own copy of the route in the browser.
  - A person who belongs to no org is refused (`403`): the key could not be used, and there would be no org for its audit record.
- **Declared hardware (pilot switch `PILOT_ALLOW_DECLARED_HARDWARE`).** Until Ledger signing exists, every vault's cold-backup key (rule C5) has no provable hardware. With the switch set to `1` on the API:
  - a Freighter or pasted key, never an in-app key (`400 DECLARED_HARDWARE_IN_APP`), may be registered as "hardware, declared, NOT verified": class `hardware_other` with `declared_hardware = true`;
  - it is shown in red in the console, on the signing page and its vault-setup screen, and in the alert emails, and its audit record says `declared: true` with a written note;
  - only then does it count as hardware for C5.

  With the switch off (unset or `0`, the default), a declared registration is refused (`403 DECLARED_HARDWARE_OFF`), and every place that builds the policy checker's input (vault import, vault-setup plan and build) treats a declared key as `external_wallet`. A vault that relies on one then fails C5, and the checker says so. Vaults created or imported while the switch was on are checked again with today's rules whenever they are listed (the console's Vaults page shows them read-only, with the C5 violation) and before every new payment (`409 WALLET_NOT_ACTIVE`). Nothing is written: turning the switch on again makes them pass again. Payment rounds already open on such a vault can still finish. While the switch is on, the Vaults page says when a vault passes C5 only because of declared hardware, and names the cold-backup key holders whose hardware was only declared (C5 is the only rule that looks at hardware, and only at cold-backup keys). Any other value stops the server at startup. Use the switch only for the internal smoke test, and remove it before design partners.
- **Signer roles and re-checks.** The policy checker needs each signer's role (owner, admin, approver or cold backup). Roles are stored per key (`signing_keys.signer_role`): Create vault sets them for its keys, and a key registered through a registration link has none, so the checker then uses its holder's org role (owner or admin; anyone else counts as an approver).
  - When a vault is added (created or imported), the role each key was checked with is stored in the wallet's checker report (`checker_report.roles`). The re-checks when vaults are listed and before every payment use those roles, with each key's holder (who registered it) and device class as they are now. So a later vault setup that gives a shared key another role does not change how an earlier vault is checked, but the result can still change with the D1 switch, with signer changes on the network, and when someone registers a key the vault already lists (for example C2, if one person then holds too much weight, or C3/C11 when a key nobody had registered turns out to be an in-app key). A key with no stored role (added on the network since, or in a vault added before roles were stored) gets its current role.
  - **Imported vaults.** Signer roles cannot be chosen at import yet. An imported vault therefore passes rule C5 only if its cold-backup key was already given the cold-backup role by Create vault; otherwise it imports read-only with the C5 violation, even when that key is a hardware key. The console's import panel says so.
- **The in-app key is never replaced.** There is one per browser profile on the signing origin. It is created only when none exists, stored with IndexedDB `add()` (which fails rather than overwrite a key another tab stored meanwhile), and refused before it is stored if the browser lets the private key be exported.
- **Audit event types** written today:
  - organisation and people: `org.created`, `member.added` (with the person's existing keys, so an org they join later has a record of them), `signing_key.registered`, `signing_key.roles_set` (the signer roles a vault setup gives its keys, with each key's previous role; roles are stored per key, so every other org the owner of a changed key belongs to also gets a record of the change, with the setup's org);
  - vaults: `vault_setup.started`, `vault_setup.funded`, `vault_setup.built`, `vault_setup.submitted`, `vault_setup.completed`, `wallet.imported`, `vault.observed_refreshed` (a fresh chain read after a round ends, written only when the sequence or the signer setup changed);
  - payments: `proposal.created`, `round.opened`, `signature.added`, `round.recheck_failed`, `round.threshold_met`, `round.submitted` (with `outcome: unknown` and an error code when the result is not known), `round.rejected`, `round.cancelled`, `round.expired`, `round.stale`, `round.failed`, `transaction.confirmed`, `transaction.failed`.

  Payloads carry IDs, hashes, public keys and, for a key registration, the signed message and its proof; never tickets or token hashes. Records for one org are written one at a time (§14.2). A transaction that writes to several orgs appends in org-id order, so two of them cannot deadlock. PGlite (development, tests and the browser demo) runs one transaction at a time.
- **Sign-in links.** `POST /v1/auth/magic-link` always answers `202` at once. The lookup, the rate limit and the email run in the background, so neither the answer nor its timing shows whether the address belongs to a member. A mail-provider call gives up after 10 seconds, and failures are logged without the link.
  - A request for an address whose request is still running is ignored before any database work, so a flood for one address costs one lookup at a time and does not show through the server's load whether the address is a member's.
  - The limit of 5 links per person per hour is counted and taken in one step under the person's row lock. A request that finds the lock held (another instance is handling the same person) sends nothing rather than wait (`SKIP LOCKED`).
  - At most 100 requests run at once; beyond that, new ones are dropped (the answer is still `202`), with at most one log line a minute. There is no per-IP limit yet.
- **Database connection (`DATABASE_SSL`).**
  - Unset or `0`: TLS only as `DATABASE_URL` says. Neon's `sslmode=require` is enforced by node-postgres as a verified connection (it warns that this will follow libpq semantics in its next major version). No TLS is right for a private network such as Railway's.
  - `1`: TLS, and the server certificate must verify against the system's trusted certificate authorities.
  - `no-verify`: TLS without checking the certificate. The server logs a warning at startup. Use it only for a provider whose certificate cannot be verified.
  - Until this change, `1` meant "encrypt without verifying"; that is now `no-verify`.
  - TLS settings in `DATABASE_URL` (`sslmode=…`) together with `DATABASE_SSL` stop the server at startup, because node-postgres would silently let the URL win.
  - A dropped idle database connection is logged instead of crashing the process.
- **HSTS.** The production server (`server.ts`) sends `Strict-Transport-Security: max-age=31536000` on every answer, the console included.
- **`SIGNER_ORIGIN`** (the signing page's address, e.g. `https://sign.academiaseul.com`) must be an exact https origin: the server refuses to start on anything else, such as a trailing slash, because CORS compares origins exactly and a wrong value would lock the signing page out without an error. It is permanent: in-app keys live in the browser storage of that origin, so a new address means new keys.
- **The signing page's production build.** `SIGNER_PRODUCTION=1 API_ORIGIN=https://<the API> npm run build -w @stellaros/signer` (`apps/signer/build-lib.ts`):
  - refuses an API address that is not a bare https origin with a public DNS name (no IP address, `localhost`, private-network name such as `*.railway.internal`, name ending in a dot, path, trailing slash or codename);
  - leaves the development shortcuts out of the bundle (the `x-dev-person` header, the `/demo/*` routes and the testnet setup panel). Opened without a link, the page only asks the person to open it from the console;
  - writes `dist/vercel.json` with the headers for every path:
    - CSP `default-src 'none'; script-src 'self'; style-src '<hash of the page's own style block>'; connect-src <the API>; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`. Styles are allowed by hash, so the page sets no `style` attributes;
    - `X-Frame-Options: DENY`, `Strict-Transport-Security: max-age=31536000`, `Cross-Origin-Opener-Policy: same-origin`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`;
    - a `Permissions-Policy` that switches off every device and sensor feature, keeping only `clipboard-write` for the page's Copy buttons. Ledger over WebHID will need `hid=(self)` (and `usb=(self)` for WebUSB);
  - checks its own output before it counts: exactly `index.html`, `app.js`, `build.json` and `vercel.json`, the SRI pin, the expected headers, and no loopback address, codename (in any case, in any file: the in-app key database is named `signing-keys` in production), development wording or route. The publish workflow re-runs this check (`npm run check:dist`).

  Freighter needs no extra CSP source: `@stellar/freighter-api` talks to the extension with `window.postMessage` on the page's own origin, and the extension's own scripts are not bound by the page's CSP. The development server (`serve.ts`) sends the same headers except HSTS, so the registration e2e runs under the production CSP.
- **Publishing the signing page.** Like the website (`demo-site`), the signing page deploys from its own branch, `signer-site`, which holds only the built files and a neutral `README.md`: never the source tree, and never the root `vercel.json` that disables deploys of source branches. The publish workflow (target `signer`, with `api_origin`) runs every check, builds the page for production, re-checks it, and opens a pull request into `signer-site`, creating the branch on its first run. It never merges: the founder merges with "Create a merge commit", and Vercel deploys that commit. The signing page's Vercel project takes no secrets: the API address in the page is public.

---

## 17. Architecture decision records

Each becomes a file under `docs/adr/` when the repo is scaffolded. **Reversible** = can change later without migrating customer funds or keys.

| ADR | Decision | Reversible? | Basis |
|---|---|---|---|
| 001 | Non-custodial control plane; StellarOS holds no vault signer (Q4 = A) | One-way in spirit; it is a brand promise | Strategy D05, §15.2 |
| 002 | Approval is an on-chain signature on the approver's device; workflow approvals only as pre-checks | Two-way | §6.2 step 7 |
| 003 | Separate signing origin, static, CSP/SRI, no third-party runtime | Two-way (costly) | §8.2 |
| 004 | Explanation computed from built XDR and recomputed in the signer; mismatch blocks | Two-way | §6.2, §9 |
| 005 | Policy compiler + checker C1–C11, property-tested, run three times | Two-way | §7.3 |
| 006 | Sequence lanes via `minSeqNum` (pending SPIKE-2); fallback serial rounds | Two-way | §7.4 |
| 007 | Vault pays own fee; fee-bump only for re-bids and Year 2 policy wallets | Two-way | Strategy §5.5 |
| 008 | TypeScript monorepo, Fastify, Next.js, Postgres + graphile-worker, Kysely. **Amended 2026-10-09:** npm workspaces instead of pnpm/Turborepo for now (pnpm is not installed on the dev machine; switching later is cheap). TypeScript pinned at 5.9.3, not the new 7.x line, until 7.x has a track record. `@stellar/stellar-sdk` 17.2.1: note that v17 exposes XDR as plain objects (`{ type, value }`), not accessor methods; code must not assume the older API | Two-way | Brief §23 |
| 009 | AWS + KMS Ed25519 for the fee key; region per Q6 | Two-way | §4.1 |
| 010 | Spec-first OpenAPI; first-party clients use public API only | Two-way | §12 |
| 011 | Drivers for every vendor; ≥2 adapters or a documented fallback before GA | Two-way | §11.1 |
| 012 | Buy history M0–6; own Go/CDP indexer M6–9 after 30-day reconciliation parity | Two-way | §11.4 |
| 013 | Hash-chained, append-only audit log with an open-source verifier | Two-way | §14.2 |
| 014 | Copilot in an isolated zone with a user-scoped token; propose-only; quarantined extractor | Two-way (but T4 is invariant) | §13 |
| 015 | Chain-neutral domain types; single Stellar implementation until ≥M24 (Q3 = B) | Two-way | §2.2 |
| 016 | Money as bigint stroops / decimal strings; floats banned by lint | One-way in practice | §2.2 |
| 017 | Open source (Apache-2.0): explainer, asset rules, audit verifier, SDK (Q9 = A) | One-way once published | Strategy §9.7 |
| 018 | No passkeys, public package names or stellar* domains until the name is final (Q1) | Two-way | Strategy §6.2 |
| 019 | **Testnet pilot login: email magic link** (single-use, short-lived token emailed through a provider adapter, e.g. Resend or Postmark). Login stays separate from signing. Company SSO is added later behind the same session layer; passkeys come once the domain is final. Founder decision 2026-10-15 | Two-way | §10 |
| 020 | **Testnet pilot hosting: Railway** for the API and Postgres; the API also serves the console on its own origin (same-origin session cookie). Vercel for static pages: the public website (with the demo and the Explainer) and the signing page, each deployed from its own branch of built files (`demo-site`, `signer-site`). Mainnet moves to AWS (KMS fee key, ADR 009). Founder decision 2026-10-15; **amended 2026-11-01:** the console is served by the API, not Vercel, and the signing page's address is a subdomain of academiaseul.com (ADR 023); **amended 2026-11-07:** the pilot runs on Render's free plan (`render.yaml`) with Neon's free Postgres instead of Railway,. The free service sleeps after 15 minutes idle (about a minute to wake), so design partners need an always-on paid instance | Two-way | §4.1, §16.6 |
| 021 | **Public demo: fully simulated, in the browser** (PGlite and a fake chain in the page; no server, no keys at risk), on Vercel. Founder decision 2026-10-15 | Two-way | — |
| 022 | **Source code: private until December 2026, then open source (Apache-2.0)** as one public repository: StellarOS packages with Treasury Console as the reference application. Earlier history stays private | One-way | — |
| 023 | **Production signing-key registration (pilot):** a one-time, 15-minute registration link from the console (fresh sign-in, tied to the session, 5 links an hour and 5 keys per person); the signing page builds the v2 message itself and shows a 16-character key code; audit records in every org of the person and email alerts to the person and the orgs' owners and admins. Declared hardware only behind a pilot switch; the old cookie route only in development; the signing page on a permanent subdomain of academiaseul.com, published from `signer-site`. The second-person check (Option B) comes before real money. Founder decision 2026-11-01 (§17.1) | Two-way, except the signing page's address (in-app keys are tied to it) | §10.2, §16.6 |

### 17.1 ADR 023: production signing-key registration

**Context.** Before the pilot, keys could be registered only through development routes: a cookie or development header, a device class and signer role typed by the caller, and a silent success when the key belonged to someone else. The pilot needs approvers to add their own keys in the live system without giving a stolen session, the server or the console an easy way to slip in a key.

**Decision (founder, 2026-11-01: "go with your recommendations").** D1–D4 are this decision's own labels, not the strategy's default decisions D01–D32.
- **Option A.** A one-time registration link from the console's Team page.
  - It needs a fresh sign-in (the session's `last_auth_at` within 15 minutes), lasts 15 minutes, works once, and dies with the console session that asked for it.
  - It is limited to 5 links per hour and 5 keys per person.
  - The separate signing page builds the registration message itself, checks the signature locally, and shows a 16-character key code.
  - The server derives the device class from the method used. In one transaction it checks the proof, saves the key and uses up the link, with an audit record in every org of the person; after the commit, it emails the person and the owners and admins of those orgs.
- **D1 (a): declared hardware.** Until Ledger signing exists, a Freighter or pasted key may be registered as "hardware, declared, not verified", only while the API's `PILOT_ALLOW_DECLARED_HARDWARE=1` is set, and never for an in-app key. It is stored as `hardware_other` with a declared flag and shown in red everywhere. With the switch off it counts as `external_wallet` for the policy checker, so rule C5 fails honestly.
- **D2: the message.** First line `Treasury Console signing-key registration v2`, then `network`, `person` (id), `key`, `device`, `nonce`, `expires`; no email or other personal data. No wallet prompt or text a person sees shows the codename: the development (v1) message now begins `Treasury Console key registration (development)`, and the testnet demo's memo is neutral. The production signing page's bundle has no codename at all: its in-app key database is named `signing-keys` (its origin starts with no keys). Development and the public demo keep the database name `stellaros-signer`, so keys already made there still load; the demo's scripts also keep a few internal identifiers (code names, not text on screen).
- **D3: the signing page's address.** A subdomain of academiaseul.com (for example `https://sign.academiaseul.com`). No code contains it: the API reads it from `SIGNER_ORIGIN`, and the signing page's build needs only the API's address (`API_ORIGIN`). It is permanent, because in-app keys live in that origin's browser storage.
- **D4: the old route.** `POST /v1/signing-keys` exists only with development auth.

**Why.** A session cookie stolen more than 15 minutes after its sign-in can no longer add a key (nor add a person who could), any add triggers alerts, and a quiet add becomes visible, for about 5 days of work. Registering a key changes nothing on the network: it lets the person sign, in Treasury Console, for any vault that lists the key as a signer, now or later (a vault the org imported may already list it). On testnet no real money is at stake, so the second-person check (about 3 more days) can wait.

**Threats and what stops them.**

| Threat | What stops it | What is left |
|---|---|---|
| Stolen console cookie | A link needs a sign-in less than 15 minutes old, the console origin and no `Authorization` header. Adding an owner, admin or approver needs the same fresh sign-in, so an owner's or admin's old cookie cannot add a look-alike person with the thief's email and register a key for them. Alerts name the person with their email. The old cookie route is development-only (D4). A link dies with its session. | A cookie used within 15 minutes of its sign-in: the Origin check stops browsers, not a script holding the cookie. A thief who can sign in fresh: see "hacked email inbox". |
| Registering someone else's key, or a key one does not hold | The SEP-53 proof covers the network, the person's id, the key, the device class, a nonce stored with the link, and the expiry. A key belongs to one person (`409 KEY_TAKEN`, and the link stays usable). | None known. |
| Replacing the in-app key | The signing page never overwrites its key (IndexedDB `add()`, refused if exportable). A key from another browser is a new key with its own audit record and alerts. | Up to 5 keys per person. |
| A quiet add | Audit records in every org of the person; email alerts to the person and the owners and admins; a "new" flag in the console for 24 hours; key codes compared by phone before a vault is created. | Alerts are best-effort (sent after the commit; a failure is logged). With `ALLOW_LOG_MAILER=1` they are only printed to the server log, and the registration's answer says so (`alertsEmailed: false`): the signing page then tells the person that no alert was emailed and to tell their owners and admins themselves. The phone check is a written step. |
| A payment link used to register, or a registration link used to pay | Separate tables and routes: each is refused on the other's routes. Neither can sign (invariant 3). | None known. |
| A hacked server | It could write a key row directly or change what the console shows. The signing page builds and checks the message itself and never signs text from the server. When a vault is created, the signing page checks that the setup transaction adds exactly the keys and weights of the plan it lists and sets the plan's thresholds, and it checks the safety rules (no single person can pay alone, approvers alone cannot change signers, losing any one key or all in-app keys still leaves signer changes possible, a hardware-type cold backup) on the device for those numbers; it stops otherwise. Its review screen shows the codes of the keys decoded from the transaction and the network it is signed for. So a key swapped into the transaction, thresholds and weights that break a safety rule (even when the plan says the same), a plan that lists the page's own in-app key as another type, and a transaction for another network than the one shown, are stopped before signing. | A key slipped into the plan itself (a key row written directly, listed under a member's name): the setup screen then shows that key's own code, so the phone check of key codes catches it, but the software does not enforce that check yet (Option B). Each key's holder, role and device type are the server's word (apart from the page's own in-app key), so a plan that gives a genuine key the wrong type or role can pass the rule check; since 2026-11-02 the written phone step asks each owner what kind of key it is and the admin to check the roles, which catches it when done. The exact thresholds and weights are also the server's word within the rules: a plan and transaction that both lower the signer-change threshold but keep every rule pass (for example from 8 to 5 with weights 2, 2, 3, 3, 3, so one approver and one owner or admin can change signers where the compiled plan needed two heavy keys and one more signer). The phone step covers the first when done; nothing catches the second yet (the compiler check on the signing page, planned before design partners). |
| A hacked console | The API serves the console, so this is the same as a hacked server. The console cannot read in-app keys (separate origin) or make the signing page sign other text. | As for a hacked server. |
| A hacked email inbox | An attacker can sign in, step up and register their own key for the victim. The victim and the org's owners and admins get an alert. Registering changes nothing on the network, and the attacker's new key signs for no vault until an admin adds it to one; the phone check before that is a written step, not enforced (Option B). | Detection depends on people reading alerts and making the call. |
| Declared hardware | Only with the pilot switch, never for an in-app key, shown in red everywhere and recorded as declared in the audit log. With the switch off, it is not hardware for C5. Vaults are checked again with the signer roles they were added with; each key's holder and device class (including this switch) are taken as they are now. | The declaration is the person's word. With the switch off, vaults added while it was on show as read-only and take no new payments; rounds already open on them can still finish. |

**Follow-up decisions (founder, 2026-11-02: "go with your recommendations").**
- **In-app key storage name.** The production signing page keeps in-app keys in the browser database `signing-keys` (development and the demo keep `stellaros-signer`). It is fixed from the first signing-page publish: renaming it later loses every in-app key on that origin.
- **The phone step covers type and role.** Before creating a vault, the admin phones each signer, compares the key code and asks what kind of key it is (an in-app key, Freighter or another wallet, or a hardware device); on the signing page the admin also checks that each role is the one meant. It stays a written step, not enforced.
- **Before design partners: the exact plan on the signing page.** The signing page will recompute the vault plan with the policy compiler from each key's role and type and require exactly that result, so a hacked server cannot lower thresholds or weights within the rules. Not built yet.
- **Signer roles at import** come after the pilot deploy. Until then an imported vault passes C5 only if its cold-backup key was set as one by Create vault.

**The switch.** `PILOT_ALLOW_DECLARED_HARDWARE`: unset or `0` is off (the default), `1` is on, and any other value stops the server at startup; the server prints a warning while it is on. Use it only for the internal smoke test, and remove it before design partners.

**What is left before real money: Option B, a second-person check.** A new key stays `pending` until a different owner or admin types the person's key code, heard by phone, on their own signing page. The signing page then refuses to set up a vault with keys it has not verified. Against a key that is not the named person's, this survives a hacked server or console; it costs about 3 days and a phone call per key. As planned it checks key codes only. A wrong type or role on a genuine key is covered by the written phone step (decided 2026-11-02), which Option B could also enforce (the type is in the signed v2 registration message). Thresholds and weights lowered within the rules need the signing page to recompute them with the policy compiler from the roles and types and require exactly that result: decided 2026-11-02 for before design partners. Also before real money: Ledger registration (SPIKE-3), a check that Freighter's `signMessage` gives the expected SEP-53 signature (SPIKE-7), and deciding whether payment rounds already open on a vault that fails a rule now should be stopped.

**The signing page's publishing (pilot PR 3).** A production build (`SIGNER_PRODUCTION=1`, an https API address) with the security headers in its own `vercel.json`, published from the `signer-site` branch through a pull request that the founder merges (§16.6).

---

## 18. Stage 2 CEO loop report

**1. What we decided.** A buildable architecture for the Year 1 product: a non-custodial treasury control plane on classic multisig, with one kernel pipeline, a separate signing origin, a policy compiler with a formal checker, sequence lanes for parallel signing, drivers for every vendor, and a hash-chained audit log. Year 2–3 features (policy wallets, Governed Wallets API, a second chain, agent budgets) have extension points but no code.

**2. Why.** Each choice turns a promise from the strategy into an architectural guarantee instead of a UI claim:

- "We can't move your money": T1, C8, Zone 4.
- "You see what you sign": explanation from bytes, recomputed in the signer.
- "No lockouts": C1, C10, C11, the fee buffer and the exit runbook.
- "Not a hostage to vendors": drivers and the two-provider cross-reads.

**3. Assumptions.**

- `minSeqNum` lanes behave as CAP-21 describes and wallets handle preconditions (SPIKE-2, SPIKE-7).
- The Ledger Stellar app clear-signs the operations we use (SPIKE-3).
- WebCrypto Ed25519 is broadly available (SPIKE-4).
- Bought history is accurate enough for M0–6 (SPIKE-6).
- AWS is acceptable for Q6.
- A 4–5 person team can ship the prototype in M1–4 (Q5, still open).

**4. What remains uncertain.**

- **Spike outcomes.** Eight spikes are listed in §15.
- **Q5 (team and capital).** This sets the pace.
- **Q6 (domicile).** This sets the region and data residency.
- **The public name (Q1, awaiting SDF).** This blocks passkeys, domains and package names, but not the build.

**5. What could kill it (architecture-specific).**

- A bug in the signer or the Explainer that lets a misleading transaction look benign. Mitigation: the corpus, fuzzing, recomputation in the signer, and a mandatory independent device in every quorum.
- A checker bug that locks a customer out. Mitigation: property tests, the observed-state re-check and the exit drill.
- Protocol churn outpacing a small team.

**6. What creates the strongest advantage.** The Explainer, the checker and the audit verifier. They are the parts competitors skip, they are open source (trust), and they compound through the corpus.

**7. What we build next (Stage 3/4), in order:**

1. **Week 1:** scaffold the monorepo and CI. Run SPIKE-2, SPIKE-3, SPIKE-7 and SPIKE-8 on testnet.
2. **Weeks 1–5:** `money` + `explainer` (classic decoder, preflight rules, corpus) + `explain-web`.
3. **Weeks 3–8:** `policy` compiler and checker with property tests, plus `chain-stellar` builders and `ChainAccess` with two testnet providers.
4. **Weeks 6–14:** kernel state machine, signing rounds, the signer SPA (Ledger, Wallets Kit, SEP-7), submission, the audit chain, and the console's Inbox, Payments and Vaults screens on testnet.
5. **Prototype exit (≈M4):** five design-partner candidates complete create vault → batch → sign → submit → reconcile on testnet on their own devices.
