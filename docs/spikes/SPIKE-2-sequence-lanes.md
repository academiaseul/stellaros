# SPIKE-2: Sequence lanes with `minSeqNum` — RESULT: CONFIRMED (protocol level)

**Date:** 2026-10-09 · **Network:** Stellar testnet · **RPC:** https://soroban-testnet.stellar.org (SDF, testnet only)
**Script:** [spikes/src/spike2-sequence-lanes.ts](../../spikes/src/spike2-sequence-lanes.ts) · **Run:** `npm run spike2 -w @stellaros/spikes`
**Throwaway account:** `GADLZKRBXMVXXBBRNSTPBQAXSCFW4B4HKUDYGZWIKVYLNNZIOYLTPTNJ` (Friendbot-funded; no value)

## Question

Can one vault have several transactions collecting signatures at the same time, each holding a pre-reserved sequence number ("lane slot"), without invalidating each other? This relies on the CAP-21 precondition `minSeqNum`: a transaction with `minSeqNum = M` and `seqNum = N` should be valid while `M ≤ account.seq < N`.

## Results (7/7 as expected)

| Case | Expected | Observed |
|---|---|---|
| 0 Control: sequence gap **without** `minSeqNum` | rejected `txBadSeq` | `txBadSeq` |
| 1 Sequence gap **with** `minSeqNum = current` (slot skipped) | success | success |
| 1b Account sequence afterwards equals the transaction's `seqNum` | true | true |
| 2 Two pre-built slots, submitted in order: slot 1 | success | success |
| 2 …slot 2 (built before slot 1 applied) | success | success |
| 3 Two pre-built slots, **later one first** | success | success |
| 3 …earlier slot afterwards | rejected `txBadSeq` | `txBadSeq` |

## What this means for the design (architecture §7.4)

- **Confirmed:** cancelled or expired slots don't block later slots. In-order submission keeps every open slot valid. Out-of-order submission invalidates only the earlier slots, which the kernel marks `STALE` and rebuilds.
- **Submitter rule stands:** hold a threshold-met round until lower open slots resolve, up to a maximum wait, then submit and mark the skipped lower slots `STALE`.

## Still open (not covered by this spike)

- **SPIKE-3:** does the Ledger Stellar app accept and clearly display transactions with `minSeqNum` preconditions? This needs a physical Ledger.
- **SPIKE-7 / SPIKE-8:** do LOBSTR, Freighter and xBull sign preconditioned transactions without altering them? This needs wallet installs.
- **Mainnet behaviour** is expected to match testnet, since this is protocol-level, but it has not been run on mainnet. It won't be until the capped beta.

Until SPIKE-3 and SPIKE-7 pass, the kernel ships with lanes **off by default** (one open round per vault). Lanes are switched on per device type as each one is verified.
