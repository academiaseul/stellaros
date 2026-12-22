# End-to-end vault check on testnet — RESULT: CONFIRMED (7/7)

**Date:** 2026-10-10 · **Network:** Stellar testnet · **Script:** [spikes/src/e2e-vault.ts](../../spikes/src/e2e-vault.ts) · **Run:** `npm run e2e -w @stellaros/spikes`
**Example vault:** `GDOQ5GWGKRDYKW6V62OAWICQEZ4A7GHMW2O3UQBVKJTOD5JD5IOBW5G6` (throwaway keys, no value)

This runs the real Year-1 code path against the live test network: the policy compiler designs the vault, the Explainer explains the creation transaction, the kernel's assembler picks exactly the signatures needed, and the network enforces the result.

| # | Check | Expected | Observed |
|---|---|---|---|
| E1 | Compiled 5-signer vault (approvers 2+2, owner/admin/backup 3 each; thresholds 4/4/8; master weight 0) created in **one atomic transaction** | success | success |
| E2 | Two approvers pay (medium = 4); assembler attaches exactly 2 signatures | success | success |
| E3 | Assembler refuses a signer change signed only by the two approvers | refuses | refuses |
| E3b | Network rejects that change if forced through anyway | operation fails | `tx_failed: [op_bad_auth]` |
| E4 | One unneeded extra signature on an otherwise valid payment | rejected | `txBadAuthExtra` |
| E5 | Admin + cold backup + one approver change signers (high = 8) | success | success |
| — | Policy checker on the compiled plan | passes | passes |

## Findings that change the design

1. **A signer change the vault isn't allowed to make fails at the *operation* level, not the transaction level.** The two approvers meet the source account's `low` threshold, so Stellar accepts the envelope. It then fails the `SetOptions` operation (`op_bad_auth`). **The fee and the sequence number are still consumed.** So "the network will reject it anyway" is not an acceptable safety net. The kernel must refuse insufficiently signed proposals *before* submission, which the assembler does (E3). This also means a failed operation can make other open rounds on the vault stale; the lane logic already handles that.
2. **Extra signatures really are fatal (E4).** This confirms the assembler's core rule: attach exactly the minimal sufficient set, never "everything we collected".
3. **The atomic creation pattern works (E1).** The new account's own key signs once to install the team's signers and switch itself off, all in one transaction. There's no window in which the vault is controlled by a single key.
