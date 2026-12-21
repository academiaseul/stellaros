# Security policy

StellarOS and Treasury Console run on the Stellar **testnet only**. The API server refuses mainnet until an independent security review is done and the fee-payer key lives in a hardware-backed key service. Do not use this software with real funds.

## Reporting a vulnerability

Please report privately by email to **jay@quorelia.org** with the subject "Security", or through GitHub's private vulnerability reporting on this repository. Do not open a public issue for a vulnerability.

Include what you found, how to reproduce it and what it affects. You will get an answer within five working days. We will tell you when it is fixed and, if you wish, credit you.

## What matters most

The design rests on invariants listed in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (section 2.1). A report that breaks any of them is the most serious kind:

1. No key held by the software can move customer funds; server keys are never vault signers.
2. Keys inside the software can never reach a signing quorum on their own.
3. Signing in to the console is never signing a transaction.
4. The signing page explains the exact bytes it signs and stops on any mismatch.
5. Every state change and its audit record are written in one database transaction.

Also in scope: the Explainer saying something that does not match a transaction, the cross-checked reads trusting a single server, and the audit verifier accepting a tampered log.

## Out of scope

Denial of service against the hosted testnet pilot, and findings that need a compromised device or browser.
