import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { explain } from '@stellaros/explainer';
import {
  STATES,
  TERMINAL,
  TransitionError,
  assemble,
  markThresholdMet,
  newLane,
  next,
  release,
  reserve,
  staleAfterChainSeq,
  submitDecision,
  LaneFullError,
  type AccountRequirement,
  type ProposalEvent,
  type ProposalState,
} from '../src/index.js';

// ---------------------------------------------------------------------------------------------
describe('proposal state machine', () => {
  const happy: ProposalEvent[] = [
    { type: 'SUBMIT_FOR_VALIDATION' },
    { type: 'VALIDATION_PASSED' },
    { type: 'RISK_PASSED' },
    { type: 'REVIEW_COMPLETE' },
    { type: 'ROUND_OPENED' },
    { type: 'THRESHOLD_MET' },
    { type: 'SUBMITTED' },
    { type: 'CONFIRMED_ONCHAIN', ledger: 1 },
  ];

  it('walks the happy path', () => {
    let s: ProposalState = 'DRAFT';
    for (const e of happy) s = next(s, e);
    expect(s).toBe('CONFIRMED');
  });

  it('cannot submit without meeting the threshold', () => {
    expect(() => next('SIGNING', { type: 'SUBMITTED' })).toThrowError(TransitionError);
    expect(() => next('AWAITING_REVIEW', { type: 'SUBMITTED' })).toThrowError(TransitionError);
  });

  it('an edit during signing returns to DRAFT (signatures void)', () => {
    expect(next('SIGNING', { type: 'EDITED' })).toBe('DRAFT');
    expect(() => next('SUBMITTED', { type: 'EDITED' })).toThrowError(TransitionError);
  });

  it('stale rounds are rebuilt and reviewed again', () => {
    expect(next('SIGNING', { type: 'SEQUENCE_CONSUMED_ELSEWHERE' })).toBe('STALE');
    expect(next('STALE', { type: 'REBUILT' })).toBe('AWAITING_REVIEW');
  });

  it('an owner or admin can cancel while signatures are being collected, not once submitted', () => {
    expect(next('SIGNING', { type: 'CANCELLED', by: 'a' })).toBe('CANCELLED');
    expect(() => next('SUBMITTED', { type: 'CANCELLED', by: 'a' })).toThrowError(TransitionError);
  });

  it('a submission with an unknown outcome leaves SUBMITTED only on chain evidence', () => {
    // Never applied before its time limit, sequence unused: it can never run, nothing was paid.
    expect(next('SUBMITTED', { type: 'NEVER_APPLIED' })).toBe('EXPIRED');
    // Another transaction used its sequence number: it can never run.
    expect(next('SUBMITTED', { type: 'SEQUENCE_CONSUMED_ELSEWHERE' })).toBe('STALE');
    // Only from SUBMITTED; a timer alone never ends a submitted proposal.
    expect(() => next('SUBMITTED', { type: 'ROUND_EXPIRED' })).toThrowError(TransitionError);
    for (const s of ['SIGNING', 'READY_TO_SUBMIT', 'CONFIRMED', 'FAILED_ONCHAIN'] as const) expect(() => next(s, { type: 'NEVER_APPLIED' })).toThrowError(TransitionError);
  });

  const anyEvent = fc.constantFrom<ProposalEvent>(
    { type: 'SUBMIT_FOR_VALIDATION' },
    { type: 'VALIDATION_PASSED' },
    { type: 'VALIDATION_FAILED', reason: 'x' },
    { type: 'RISK_PASSED' },
    { type: 'RISK_HOLD', reason: 'x' },
    { type: 'RISK_BLOCKED', reason: 'x' },
    { type: 'HOLD_RELEASED', by: 'a' },
    { type: 'REVIEW_COMPLETE' },
    { type: 'ROUND_OPENED' },
    { type: 'THRESHOLD_MET' },
    { type: 'APPROVER_REJECTED', by: 'a' },
    { type: 'ROUND_EXPIRED' },
    { type: 'SEQUENCE_CONSUMED_ELSEWHERE' },
    { type: 'NEVER_APPLIED' },
    { type: 'REBUILT' },
    { type: 'SUBMITTED' },
    { type: 'CONFIRMED_ONCHAIN', ledger: 1 },
    { type: 'FAILED_ONCHAIN', reason: 'x' },
    { type: 'EDITED' },
    { type: 'CANCELLED', by: 'a' },
  );

  it('property: every path to SUBMITTED passes THRESHOLD_MET after the last edit or rebuild; terminal states never move', () => {
    fc.assert(
      fc.property(fc.array(anyEvent, { maxLength: 40 }), (events) => {
        let s: ProposalState = 'DRAFT';
        let thresholdMetSinceReset = false;
        for (const e of events) {
          let to: ProposalState;
          try {
            to = next(s, e);
          } catch (err) {
            expect(err).toBeInstanceOf(TransitionError);
            continue;
          }
          expect(TERMINAL.has(s)).toBe(false);
          if (e.type === 'EDITED' || e.type === 'REBUILT') thresholdMetSinceReset = false;
          if (e.type === 'THRESHOLD_MET') thresholdMetSinceReset = true;
          if (to === 'SUBMITTED') expect(thresholdMetSinceReset).toBe(true);
          s = to;
        }
      }),
      { numRuns: 5000 },
    );
  });

  it('every non-terminal state has at least one way forward (no dead ends)', () => {
    const events: ProposalEvent[] = [
      { type: 'SUBMIT_FOR_VALIDATION' }, { type: 'VALIDATION_PASSED' }, { type: 'RISK_PASSED' }, { type: 'HOLD_RELEASED', by: 'a' },
      { type: 'REVIEW_COMPLETE' }, { type: 'ROUND_OPENED' }, { type: 'THRESHOLD_MET' }, { type: 'REBUILT' }, { type: 'SUBMITTED' },
      { type: 'CONFIRMED_ONCHAIN', ledger: 1 }, { type: 'CANCELLED', by: 'a' },
    ];
    for (const s of STATES) {
      if (TERMINAL.has(s)) continue;
      const exits = events.filter((e) => {
        try {
          next(s, e);
          return true;
        } catch {
          return false;
        }
      });
      expect(exits.length, `state ${s} has no exit`).toBeGreaterThan(0);
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe('signature assembler', () => {
  const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
  const vault = kp(1);
  const [a, b, owner, admin, backup, outsider] = [kp(2), kp(3), kp(5), kp(6), kp(7), kp(9)];
  const vaultReq: AccountRequirement = {
    account: vault.publicKey(),
    required: 'medium',
    thresholds: { low: 4, medium: 4, high: 8 },
    signers: [
      { key: a.publicKey(), weight: 2 },
      { key: b.publicKey(), weight: 2 },
      { key: owner.publicKey(), weight: 3 },
      { key: admin.publicKey(), weight: 3 },
      { key: backup.publicKey(), weight: 3 },
      { key: vault.publicKey(), weight: 0 },
    ],
  };

  const unsigned = () =>
    new TransactionBuilder(new Account(vault.publicKey(), '10'), { fee: '100', networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.payment({ destination: outsider.publicKey(), asset: Asset.native(), amount: '1' }))
      .setTimeout(0)
      .build();

  const sig = (signer: Keypair, tx = unsigned()) => ({ publicKey: signer.publicKey(), signature: tx.getKeypairSignature(signer) });

  it('attaches exactly the signatures needed and the Explainer confirms the weight', () => {
    const tx = unsigned();
    const result = assemble(tx, [sig(a), sig(b), sig(owner)], [vaultReq]);
    expect(result.ok).toBe(true);
    // Heaviest first: owner (3) + one approver (2) = 5 ≥ 4; the other approver is unused.
    expect(result.attached).toHaveLength(2);
    expect(result.attached).toContain(owner.publicKey());
    expect(result.unused).toHaveLength(1);
    expect(tx.signatures).toHaveLength(2);
    const e = explain({ xdr: tx.toXDR(), network: 'testnet', context: { accounts: [{ address: vault.publicKey(), thresholds: vaultReq.thresholds, signers: vaultReq.signers }] } });
    expect(e.thresholds[0]).toMatchObject({ weightNeeded: 4, weightPresent: 5 });
  });

  it('refuses when the threshold is not met and attaches nothing', () => {
    const tx = unsigned();
    const r = assemble(tx, [sig(a)], [vaultReq]);
    expect(r.ok).toBe(false);
    expect(r.coverage[0]).toEqual({ account: vault.publicKey(), needed: 4, present: 2, met: false });
    expect(tx.signatures).toHaveLength(0);
  });

  it('rejects forged, foreign-transaction, non-signer and duplicate signatures', () => {
    const tx = unsigned();
    const other = new TransactionBuilder(new Account(vault.publicKey(), '99'), { fee: '100', networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.bumpSequence({ bumpTo: '1' }))
      .setTimeout(0)
      .build();
    const r = assemble(
      tx,
      [
        sig(a, tx),
        { publicKey: b.publicKey(), signature: other.getKeypairSignature(b) }, // signed a different transaction
        sig(outsider, tx), // valid signature, not a signer
        sig(a, tx), // duplicate
        { publicKey: owner.publicKey(), signature: Buffer.alloc(64, 1).toString('base64') }, // forged
      ],
      [vaultReq],
    );
    expect(r.rejected.map((x) => x.reason).sort()).toEqual(['bad_signature', 'bad_signature', 'duplicate', 'not_a_signer']);
    expect(r.ok).toBe(false);
  });

  it('signer changes need high: two approvers are not enough', () => {
    const tx = unsigned();
    const r = assemble(tx, [sig(a, tx), sig(b, tx)], [{ ...vaultReq, required: 'high' }]);
    expect(r.ok).toBe(false);
    const tx2 = unsigned();
    const r2 = assemble(tx2, [sig(admin, tx2), sig(backup, tx2), sig(a, tx2)], [{ ...vaultReq, required: 'high' }]);
    expect(r2.ok).toBe(true);
    expect(r2.attached).toHaveLength(3);
  });

  it('one key counts for several accounts without being attached twice', () => {
    const tx = unsigned();
    const second: AccountRequirement = { account: kp(20).publicKey(), required: 'low', thresholds: { low: 1, medium: 2, high: 3 }, signers: [{ key: owner.publicKey(), weight: 1 }] };
    const r = assemble(tx, [sig(owner, tx), sig(a, tx), sig(b, tx)], [vaultReq, second]);
    expect(r.ok).toBe(true);
    expect(new Set(r.attached).size).toBe(r.attached.length);
    expect(tx.signatures).toHaveLength(r.attached.length);
  });
});

// ---------------------------------------------------------------------------------------------
describe('sequence lanes (SPIKE-2 semantics)', () => {
  it('reserves increasing slots with minSeqNum = base, never reusing slots', () => {
    const lane = newLane(1000n, 3);
    expect(reserve(lane, 'r1', 0)).toEqual({ slot: 1, seq: 1001n, minSeq: 1000n });
    const r2 = reserve(lane, 'r2', 0);
    release(lane, 1);
    expect(reserve(lane, 'r3', 0).slot).toBe(3);
    expect(r2.seq).toBe(1002n);
  });

  it('defaults to one open round per vault until device spikes pass', () => {
    const lane = newLane(5n);
    reserve(lane, 'r1', 0);
    expect(() => reserve(lane, 'r2', 0)).toThrowError(LaneFullError);
  });

  it('waits for lower open slots, then submits and invalidates them after the max wait', () => {
    const lane = newLane(1000n, 3);
    reserve(lane, 'low', 0);
    reserve(lane, 'high', 0);
    markThresholdMet(lane, 2, 100);
    expect(submitDecision(lane, 2, 200, 1000)).toMatchObject({ action: 'wait', until: 1100 });
    expect(submitDecision(lane, 2, 1100, 1000)).toEqual({ action: 'submit', invalidates: ['low'] });
    release(lane, 1);
    expect(submitDecision(lane, 2, 200, 1000)).toEqual({ action: 'submit', invalidates: [] });
  });

  it('marks rounds stale when the chain sequence passes their slot (out-of-band transactions)', () => {
    const lane = newLane(1000n, 3);
    reserve(lane, 'a', 0);
    reserve(lane, 'b', 0);
    reserve(lane, 'c', 0);
    expect(staleAfterChainSeq(lane, 1002n)).toEqual(['a', 'b']);
  });
});
