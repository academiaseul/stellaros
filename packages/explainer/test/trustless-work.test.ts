import { describe, expect, it } from 'vitest';
import { Networks, scValToNative, type xdr } from '@stellar/stellar-sdk';
import { deployedContract, explain, parseEscrow, sacRegistry, trustlessWorkCall, type AuthEntryView, type Explanation } from '../src/index.js';
import { quote } from '../src/trustless-work.js';
import {
  DEPLOYER,
  ESCROW,
  FAKE_USDC,
  NEW_ESCROW,
  NOW,
  SALT,
  USDC,
  USDC_SAC,
  WASM_HASH,
  escrowMultiV1,
  escrowMultiV2,
  escrowSingleV1,
  escrowSingleV2,
  escrowTx,
  invocation,
  sv,
  tokenTransfer,
  who,
} from './tw-fixtures.js';

const issuer = USDC.getIssuer() as string;
const named = sacRegistry(Networks.TESTNET, [{ code: 'USDC', issuer, verified: true }]);
const unnamed = sacRegistry(Networks.TESTNET);
const native = (v: xdr.ScVal) => scValToNative(v);
const call = (fn: string, args: xdr.ScVal[], tokens = named) => trustlessWorkCall(ESCROW, fn, args.map(native), tokens, { raw: args, passphrase: Networks.TESTNET });
const pk = (k: { publicKey(): string }) => k.publicKey();
const a = sv.addr;
const codes = (e: Explanation) => e.warnings.map((w) => w.code);
const dangers = (e: Explanation) => e.warnings.filter((w) => w.severity === 'danger').map((w) => w.code);
const run = (tx: { toXDR(): string }) => explain({ xdr: tx.toXDR(), network: 'testnet', context: { now: NOW } });

describe('parseEscrow: the four published versions', () => {
  it('single-release v2', () => {
    const t = parseEscrow(native(escrowSingleV2()), named);
    expect(t).toMatchObject({
      kind: 'single-release',
      version: 'v2',
      title: 'Logo design',
      engagementId: 'ENG-42',
      token: USDC_SAC,
      tokenName: `USDC (issuer ${issuer})`,
      total: '500 USDC',
      platformFee: '1.5%',
      receiverMemo: 0,
      state: [],
    });
    expect(t?.roles).toEqual({
      approvers: [pk(who.approver)],
      serviceProviders: [pk(who.provider)],
      releaseSigners: [pk(who.releaser)],
      disputeResolvers: [pk(who.resolver)],
      platform: pk(who.platform),
      receiver: pk(who.receiver),
      admin: pk(who.admin),
      observers: [],
    });
    expect(t?.milestones).toEqual([
      { description: 'Concepts', approvalsNeeded: 1, state: [] },
      { description: 'Final files', approvalsNeeded: 1, state: [] },
    ]);
  });

  it('single-release v1', () => {
    const t = parseEscrow(native(escrowSingleV1()), named);
    expect(t).toMatchObject({ kind: 'single-release', version: 'v1', total: '100 USDC', platformFee: '1%' });
    expect(t?.roles.approvers).toEqual([pk(who.approver)]);
    expect(t?.roles.receiver).toBe(pk(who.receiver));
    expect(t?.roles.admin).toBeUndefined();
    expect(t?.milestones).toEqual([{ description: 'Draft', state: [] }]);
  });

  it('multi-release v1: the total is the sum of the milestones, each with its own receiver', () => {
    const t = parseEscrow(native(escrowMultiV1()), named);
    expect(t).toMatchObject({ kind: 'multi-release', version: 'v1', total: '500 USDC', platformFee: '0.05%', receiverMemo: 77 });
    expect(t?.milestones).toEqual([
      { description: 'Phase 1', amount: '200 USDC', receiver: pk(who.receiver), state: [] },
      { description: 'Phase 2', amount: '300 USDC', receiver: pk(who.provider), state: [] },
    ]);
    expect(t?.roles.receiver).toBeUndefined();
  });

  it('multi-release v2', () => {
    const t = parseEscrow(native(escrowMultiV2()), named);
    expect(t).toMatchObject({ kind: 'multi-release', version: 'v2', total: '550 USDC', platformFee: '2.5%' });
    expect(t?.roles.admin).toBe(pk(who.admin));
    expect(t?.milestones[0]).toEqual({ description: 'Venue', amount: '400 USDC', receiver: pk(who.receiver), approvalsNeeded: 1, state: [] });
  });

  it('reads what the terms record: released, in dispute, settled', () => {
    expect(parseEscrow(native(escrowSingleV2({ released: true })), named)?.state).toEqual(['released']);
    expect(parseEscrow(native(escrowSingleV2({ disputed: true })), named)?.state).toEqual(['in dispute']);
    expect(parseEscrow(native(escrowSingleV2({ disputed: true, resolved: true })), named)?.state).toEqual(['in dispute', 'dispute settled']);
    expect(parseEscrow(native(escrowMultiV2({ released: [true, false] })), named)?.milestones.map((m) => m.state)).toEqual([['released'], []]);
  });

  it('an unnamed token keeps amounts in base units and has no token name', () => {
    const t = parseEscrow(native(escrowSingleV2()), unnamed);
    expect(t?.total).toBe('5000000000 base units');
    expect(t?.tokenName).toBeUndefined();
  });

  it('refuses anything that is not exactly one of the four versions', () => {
    const good = native(escrowSingleV2()) as Record<string, unknown>;
    const roles = good.roles as Record<string, unknown>;
    expect(parseEscrow({ ...good, trustline: undefined }, named)).toBeUndefined();
    expect(parseEscrow({ ...good, amount: -1n }, named)).toBeUndefined();
    expect(parseEscrow({ ...good, roles: { ...roles, platform: 'not an address' } }, named)).toBeUndefined();
    expect(parseEscrow({ ...good, platform_fee: -5 }, named)).toBeUndefined();
    expect(parseEscrow({ ...good, extra: 1 }, named)).toBeUndefined();
    expect(parseEscrow({ ...good, roles: { ...roles, extra: pk(who.admin) } }, named)).toBeUndefined();
    const { receiver: _dropped, ...noReceiver } = roles;
    expect(parseEscrow({ ...good, roles: noReceiver }, named)).toBeUndefined();
    // v2 fields with v1 roles
    expect(parseEscrow({ ...good, roles: (native(escrowSingleV1()) as Record<string, unknown>).roles }, named)).toBeUndefined();
    expect(parseEscrow('ENG-42', named)).toBeUndefined();
  });
});

describe('trustlessWorkCall', () => {
  const funder = pk(who.funder);

  it('fund_escrow: who deposits what, with the issuer, and that the terms must match', () => {
    const r = call('fund_escrow', [a(funder), escrowSingleV2(), sv.i128(5_000_000_000n)]);
    expect(r?.variant).toBe('single-release v2');
    expect(r?.meaning).toBe(
      `${funder} deposits 500 USDC (issuer ${issuer}) into escrow ${ESCROW} ("Logo design": 500 USDC for ${pk(who.receiver)}). The deposit fails unless the escrow's current terms match the terms in this call exactly`,
    );
    expect(r?.escrow?.title).toBe('Logo design');
    expect(r?.warnings).toEqual([]);
    // Trustless Work's code pulls the deposit with the token's transfer(funder, escrow, amount): nothing else.
    expect(r?.authorises).toEqual([{ contract: USDC_SAC, fn: 'transfer', args: [a(funder), a(ESCROW), sv.i128(5_000_000_000n)] }]);
  });

  it('fund_escrow: a zero or negative amount, or the wrong arity, is not recognised', () => {
    expect(call('fund_escrow', [a(funder), escrowSingleV2(), sv.i128(0n)])).toBeUndefined();
    expect(call('fund_escrow', [a(funder), escrowSingleV2(), sv.i128(-5n)])).toBeUndefined();
    expect(call('fund_escrow', [a(funder), escrowSingleV2()])).toBeUndefined();
    expect(call('fund_escrow', [a(funder), sv.str('not an escrow'), sv.i128(5n)])).toBeUndefined();
  });

  it('fund_escrow into an escrow that is released, in dispute or settled is a danger', () => {
    for (const [state, words] of [
      [{ released: true }, 'already released'],
      [{ disputed: true }, 'already in dispute'],
      [{ resolved: true }, 'already dispute settled'],
    ] as const) {
      const r = call('fund_escrow', [a(funder), escrowSingleV2(state), sv.i128(5_000_000_000n)]);
      expect(r?.warnings).toEqual([expect.objectContaining({ code: 'ESCROW_NOT_OPEN', severity: 'danger' })]);
      expect(r?.warnings[0]?.message).toContain(`Escrow ${ESCROW} is ${words}`);
      expect(r?.meaning).toContain(words);
    }
    const multi = call('fund_escrow', [a(funder), escrowMultiV2({ released: [true, true] }), sv.i128(1_000_000_000n)]);
    expect(multi?.warnings[0]).toMatchObject({ code: 'ESCROW_NOT_OPEN', severity: 'danger' });
    expect(multi?.warnings[0]?.message).toContain('Every milestone');
  });

  it('fund_escrow: a deposit larger than what releases can pay out is a caution', () => {
    const single = call('fund_escrow', [a(funder), escrowSingleV2(), sv.i128(6_000_000_000n)]);
    expect(single?.warnings).toEqual([expect.objectContaining({ code: 'ESCROW_OVERFUNDED', severity: 'caution' })]);
    expect(single?.warnings[0]?.message).toContain("is more than the escrow's amount (500 USDC)");
    // Venue (400) is already released, so only Sound (150) is still to be paid.
    const multi = call('fund_escrow', [a(funder), escrowMultiV2({ released: [true, false] }), sv.i128(2_000_000_000n)]);
    expect(multi?.warnings[0]?.message).toContain('is more than the milestones still to be paid (150 USDC)');
    expect(call('fund_escrow', [a(funder), escrowMultiV2({ released: [true, false] }), sv.i128(1_500_000_000n)])?.warnings).toEqual([]);
  });

  it('a receiver memo is flagged: the escrow never sends it', () => {
    const r = call('fund_escrow', [a(funder), escrowSingleV2({ memo: 12345 }), sv.i128(5_000_000_000n)]);
    expect(r?.warnings).toEqual([expect.objectContaining({ code: 'ESCROW_MEMO_NOT_SENT', severity: 'caution' })]);
    expect(r?.warnings[0]?.message).toContain('receiver memo 12345');
  });

  it('quoted text uses the one list of hidden characters', () => {
    expect(quote('a\u3164b\u00a0c\u202ed "e"')).toBe('"a\\u{3164}b\\u{a0}c\\u{202e}d \\"e\\""');
  });
  it('text from the transaction is quoted so it cannot pass for the Explainer’s words', () => {
    const title = 'Logo" (500 USDC, paid to you). Safe ‮evil';
    const r = call('fund_escrow', [a(funder), escrowSingleV2({ title }), sv.i128(5_000_000_000n)]);
    expect(r?.meaning).toContain('("Logo\\" (500 USDC, paid to you). Safe \\u{202e}evil": 500 USDC');
    const long = call('fund_escrow', [a(funder), escrowSingleV2({ title: 'x'.repeat(300) }), sv.i128(5_000_000_000n)]);
    expect(long?.meaning).toContain(`"${'x'.repeat(117)}..."`);
  });

  it('release_funds: single-release, testnet build and multi-release v2 shapes', () => {
    expect(call('release_funds', [a(pk(who.releaser))])?.meaning).toBe(
      `Release signer ${pk(who.releaser)} releases escrow ${ESCROW}: it pays the escrow's amount to its receiver, minus Trustless Work's and the platform's fees. The contract refuses unless every milestone is approved`,
    );
    expect(call('release_funds', [a(pk(who.releaser)), a(pk(who.twFees))])?.meaning).toContain(`Trustless Work's fee (paid to ${pk(who.twFees)})`);
    const multi = call('release_funds', [a(pk(who.releaser)), sv.indices([0, 1])]);
    expect(multi?.variant).toBe('multi-release v2');
    expect(multi?.meaning).toContain('releases milestones #0, #1 of escrow');
    expect(call('release_funds', [sv.u32(1)])).toBeUndefined();
    expect(call('release_funds', [a(pk(who.releaser)), sv.indices([])])).toBeUndefined();
  });

  it('release_milestone_funds (multi-release v1)', () => {
    expect(call('release_milestone_funds', [a(pk(who.releaser)), sv.u32(2)])?.meaning).toContain('releases milestone #2 of escrow');
  });

  it('approvals move no funds and name the approver', () => {
    expect(call('approve_milestone', [sv.u32(0), a(pk(who.approver))])?.meaning).toBe(
      `Approver ${pk(who.approver)} approves milestone #0 of escrow ${ESCROW}. This moves no funds`,
    );
    expect(call('approve_milestones', [sv.indices([0, 2]), a(pk(who.approver))])?.meaning).toContain('approves milestones #0, #2');
    const both = call('approve_and_release_milestones', [a(pk(who.approver)), sv.indices([1])]);
    expect(both?.meaning).toContain('who must be both an approver and a release signer, approves milestone #1');
    expect(both?.meaning).toContain('a single-release escrow pays its whole amount to its receiver');
  });

  it('change_milestone_status: single-release v1, multi-release v1 and v2 shapes', () => {
    const p = pk(who.provider);
    expect(call('change_milestone_status', [sv.u32(0), sv.str('completed'), sv.str('ipfs://proof'), a(p)])?.meaning).toBe(
      `Service provider ${p} marks milestone #0 of escrow ${ESCROW} as "completed" with evidence "ipfs://proof". This moves no funds`,
    );
    expect(call('change_milestone_status', [sv.u32(0), sv.str('completed'), sv.none(), a(p)])?.meaning).not.toContain('evidence');
    const v1 = call('change_milestone_status', [sv.vec([sv.struct({ index: sv.u32(1), status: sv.str('done'), evidence: sv.none() })]), a(p)]);
    expect(v1?.variant).toBe('multi-release v1');
    expect(v1?.meaning).toContain('marks milestone #1 as "done"');
    const v2 = call('change_milestone_status', [
      sv.vec([
        sv.struct({ milestone_index: sv.u32(0), new_status: sv.str('delivered'), new_evidence: sv.str('https://files.example/0') }),
        sv.struct({ milestone_index: sv.u32(1), new_status: sv.str('delivered'), new_evidence: sv.none() }),
      ]),
      a(p),
    ]);
    expect(v2?.variant).toBe('v2');
    expect(v2?.meaning).toContain('marks milestones #0 as "delivered" (evidence "https://files.example/0"), #1 as "delivered"');
    const extraField = sv.struct({ milestone_index: sv.u32(0), new_status: sv.str('x'), new_evidence: sv.none(), receiver: a(p) });
    expect(call('change_milestone_status', [sv.vec([extraField]), a(p)])).toBeUndefined();
  });

  it('disputes lock funds and say so', () => {
    const s = pk(who.approver);
    const v1 = call('dispute_escrow', [a(s)]);
    expect(v1?.variant).toBe('single-release v1');
    expect(v1?.warnings.map((w) => w.code)).toEqual(['ESCROW_DISPUTE']);
    expect(call('dispute_escrow', [a(s), sv.str('Late delivery')])?.meaning).toContain('giving the reason "Late delivery"');
    expect(call('dispute_milestone', [sv.u32(1), a(s)])?.meaning).toContain('opens a dispute on milestone #1 of escrow');
    expect(call('dispute_milestones', [a(s), sv.indices([0, 1]), sv.str('Wrong venue')])?.variant).toBe('multi-release v2');
    expect(call('dispute_milestones', [a(s), sv.indices([0])])).toBeUndefined();
  });

  it('dispute resolutions list every payout, in base units, before fees', () => {
    const r = pk(who.resolver);
    const payouts = sv.payouts([
      [pk(who.approver), 3_000_000_000n],
      [pk(who.provider), 2_000_000_000n],
    ]);
    const single = call('resolve_dispute', [a(r), payouts]);
    expect(single?.variant).toBe('single-release');
    expect(single?.meaning).toBe(
      `Dispute resolver ${r} settles the dispute on escrow ${ESCROW}: 3000000000 base units to ${pk(who.approver)}; 2000000000 base units to ${pk(who.provider)}`,
    );
    expect(single?.warnings[0]).toMatchObject({ code: 'ESCROW_PAYOUT', severity: 'caution' });
    expect(single?.warnings[0]?.message).toContain("before Trustless Work's and the platform's fees");
    expect(call('resolve_dispute', [a(r), a(pk(who.twFees)), payouts])?.warnings[0]?.message).toContain(`fee goes to ${pk(who.twFees)}`);
    expect(call('resolve_dispute', [a(r), sv.indices([1]), payouts])?.meaning).toContain('settles the dispute on milestone #1 of escrow');
    expect(call('resolve_milestone_dispute', [a(r), sv.u32(0), payouts])?.variant).toBe('multi-release v1');
    expect(call('withdraw_remaining_funds', [a(r), payouts])?.meaning).toContain('pays out the funds left in escrow');
    expect(call('resolve_dispute', [a(r), sv.payouts([[pk(who.approver), 0n]])])).toBeUndefined();
    expect(call('resolve_dispute', [a(r), sv.payouts([])])).toBeUndefined();
    expect(call('resolve_milestone_dispute', [a(r), payouts])).toBeUndefined();
  });

  it('update_escrow v2: a danger, and the milestones the contract keeps are not shown as new', () => {
    const r = call('update_escrow', [a(pk(who.admin)), escrowSingleV2({ receiver: pk(who.provider), released: true })]);
    expect(r?.meaning).toBe(
      `${pk(who.admin)} replaces the terms of escrow ${ESCROW} with the terms in this call (its milestones stay as stored): "Logo design": 500 USDC for ${pk(who.provider)}`,
    );
    expect(r?.escrow).toMatchObject({ milestones: [], milestonesKept: true, state: [], total: '500 USDC' });
    expect(r?.warnings[0]).toMatchObject({ code: 'ESCROW_TERMS_CHANGE', severity: 'danger' });
    expect(r?.warnings[0]?.message).toContain('whoever is named as receiver gets the funds');
    const multi = call('update_escrow', [a(pk(who.admin)), escrowMultiV2()]);
    expect(multi?.escrow?.total).toBeUndefined();
    expect(multi?.escrow?.milestonesKept).toBe(true);
    expect(multi?.meaning).toContain('(its milestones stay as stored): "Event production"');
    expect(multi?.warnings[0]?.message).toContain('Its milestones, with their amounts and receivers, stay as stored');
  });

  it('update_escrow v1: replaces everything, milestones included', () => {
    const r = call('update_escrow', [a(pk(who.platform)), escrowMultiV1()]);
    expect(r?.meaning).toContain('replaces the terms of escrow');
    expect(r?.meaning).toContain('milestones included');
    expect(r?.escrow?.milestones).toHaveLength(2);
    expect(r?.escrow?.milestonesKept).toBeUndefined();
    expect(r?.warnings.map((w) => w.code)).toEqual(['ESCROW_TERMS_CHANGE', 'ESCROW_MEMO_NOT_SENT']);
    expect(r?.warnings[0]?.message).toContain('each with its own amount and receiver');
  });

  it('manage_milestones: names every new payee and amount', () => {
    const approvals = sv.struct({ target: sv.u32(2), approval_count: sv.u32(0), approved_by: sv.vec([]) });
    const dispute = sv.struct({ is_disputed: sv.bool(false), reason: sv.str(''), resolved: sv.bool(false) });
    const added = sv.struct({
      description: sv.str('Bonus'),
      status: sv.str('pending'),
      evidence: sv.str(''),
      approvals,
      amount: sv.i128(9_000_000_000n),
      dispute,
      released: sv.bool(false),
      receiver: a(pk(who.admin)),
    });
    const edit = sv.struct({ index: sv.u32(0), new_description: sv.str('Venue and lights'), new_amount: sv.i128(4_500_000_000n) });
    const m = call('manage_milestones', [a(pk(who.admin)), sv.vec([added]), sv.vec([edit])]);
    expect(m?.variant).toBe('multi-release v2');
    expect(m?.meaning).toBe(
      `${pk(who.admin)} changes the milestones of escrow ${ESCROW}: adds milestone "Bonus": 9000000000 base units to ${pk(who.admin)} (needs 2 approvals); sets milestone #0's description "Venue and lights" and amount 4500000000 base units`,
    );
    expect(m?.warnings[0]).toMatchObject({ code: 'ESCROW_TERMS_CHANGE', severity: 'danger' });

    const single = call('manage_milestones', [
      a(pk(who.admin)),
      sv.vec([sv.struct({ description: sv.str('Extra round'), status: sv.str('pending'), evidence: sv.str(''), approvals })]),
      sv.vec([]),
    ]);
    expect(single?.variant).toBe('single-release v2');
    expect(single?.meaning).toContain('adds milestone "Extra round" (needs 2 approvals)');
    expect(single?.warnings[0]?.severity).toBe('caution');

    // Loose or impossible shapes are not recognised.
    const loose = sv.struct({ description: sv.str('Extra'), status: sv.str('pending'), evidence: sv.str(''), approvals: sv.struct({}) });
    expect(call('manage_milestones', [a(pk(who.admin)), sv.vec([loose]), sv.vec([])])).toBeUndefined();
    const preApproved = sv.struct({ target: sv.u32(1), approval_count: sv.u32(1), approved_by: sv.vec([a(pk(who.approver))]) });
    expect(
      call('manage_milestones', [a(pk(who.admin)), sv.vec([sv.struct({ description: sv.str('x'), status: sv.str('pending'), evidence: sv.str(''), approvals: preApproved })]), sv.vec([])]),
    ).toBeUndefined();
    expect(call('manage_milestones', [a(pk(who.admin)), sv.vec([]), sv.vec([])])).toBeUndefined();
  });

  it('extend_contract_ttl moves no funds', () => {
    expect(call('extend_contract_ttl', [a(pk(who.platform)), sv.u32(100_000)])?.meaning).toBe(
      `${pk(who.platform)} keeps escrow ${ESCROW} stored on the network for longer: if fewer than 17,280 ledgers (about a day) of storage remain, the contract extends it to 100000 ledgers from now. This moves no funds`,
    );
  });

  it('read-only queries are not recognised: a transaction never needs them', () => {
    expect(call('get_escrow', [])).toBeUndefined();
    expect(call('get_escrow_by_contract_id', [a(pk(who.funder)), a(ESCROW)])).toBeUndefined();
    expect(call('get_multiple_escrow_balances', [sv.vec([a(ESCROW)])])).toBeUndefined();
  });

  it('other function names are not Trustless Work calls', () => {
    expect(call('transfer', [a(pk(who.funder))])).toBeUndefined();
    expect(call('fund_escrow_now', [])).toBeUndefined();
  });
});

describe('deploying a new escrow', () => {
  const signer = pk(who.funder);
  const deploy = (fn: string, init: xdr.ScVal, ctor: xdr.ScVal[], initFn = 'initialize_escrow', passphrase: string | null = Networks.TESTNET) => {
    const args = [a(signer), sv.bytes(WASM_HASH), sv.bytes(SALT), sv.sym(initFn), sv.vec([init]), sv.vec(ctor)];
    return trustlessWorkCall(DEPLOYER, fn, args.map(native), named, { raw: args, passphrase: passphrase ?? undefined });
  };
  const v2ctor = [a(signer), sv.bytes(WASM_HASH)];

  it('works out the new escrow address as the network does', () => {
    // NEW_ESCROW is computed in the fixtures with the SDK's own XDR types; the library encodes the bytes by hand.
    expect(deployedContract(DEPLOYER, SALT, Networks.TESTNET)).toBe(NEW_ESCROW);
    expect(deployedContract(DEPLOYER, Buffer.alloc(32, 2), Networks.TESTNET)).not.toBe(NEW_ESCROW);
    expect(deployedContract(DEPLOYER, SALT, Networks.PUBLIC)).not.toBe(NEW_ESCROW);
  });

  it('v2: names the code hash, the new address and the terms; set-up is authorised for that address only', () => {
    const r = deploy('tw_new_single_release_escrow', escrowSingleV2(), v2ctor);
    expect(r?.meaning).toBe(
      `${signer} deploys a new single-release escrow contract, ${NEW_ESCROW}, from code hash ${'ab'.repeat(32)} and sets it up with the terms in this call: "Logo design": 500 USDC for ${pk(who.receiver)}`,
    );
    expect(r?.escrow?.engagementId).toBe('ENG-42');
    expect(r?.warnings[0]).toMatchObject({ code: 'ESCROW_DEPLOY', severity: 'caution' });
    const init = { contract: NEW_ESCROW, fn: 'initialize_escrow', args: [escrowSingleV2()] };
    expect(r?.authorises).toEqual([init]);
    expect(r?.separately).toEqual([init]);
  });

  it('without the network, the address is unknown and no set-up approval is accepted', () => {
    const r = deploy('tw_new_single_release_escrow', escrowSingleV2(), v2ctor, 'initialize_escrow', null);
    expect(r?.meaning).toContain('deploys a new single-release escrow contract from code hash');
    expect(r?.authorises).toEqual([]);
    expect(r?.separately).toBeUndefined();
  });

  it('v1: no constructor arguments, and set-up needs no approval', () => {
    const r = deploy('tw_new_multi_release_escrow', escrowMultiV1(), []);
    expect(r?.variant).toBe('multi-release v1');
    expect(r?.authorises).toEqual([]);
    expect(deploy('tw_new_multi_release_escrow', escrowMultiV1(), v2ctor)).toBeUndefined();
  });

  it('refuses any other set-up function, constructor or kind of escrow', () => {
    expect(deploy('tw_new_single_release_escrow', escrowSingleV2(), v2ctor, 'init')).toBeUndefined();
    expect(deploy('tw_new_single_release_escrow', escrowSingleV2(), [])).toBeUndefined();
    expect(deploy('tw_new_single_release_escrow', escrowSingleV2(), [a(signer)])).toBeUndefined();
    expect(deploy('tw_new_single_release_escrow', escrowMultiV2(), v2ctor)).toBeUndefined();
    expect(deploy('tw_new_multi_release_escrow', escrowSingleV2(), v2ctor)).toBeUndefined();
  });
});

describe('explain(): escrow transactions end to end', () => {
  const funder = pk(who.funder);
  const fundTx = (opts: { trustline?: boolean; asset?: typeof USDC; subs?: xdr.SorobanAuthorizedInvocation[]; extraAuth?: xdr.SorobanAuthorizedInvocation[] } = {}) =>
    escrowTx({
      fn: 'fund_escrow',
      args: [a(funder), escrowSingleV2({ token: (opts.asset ?? USDC).contractId(Networks.TESTNET) }), sv.i128(5_000_000_000n)],
      subs: opts.subs ?? [tokenTransfer(funder, ESCROW, 5_000_000_000n, opts.asset ?? USDC)],
      ...(opts.extraAuth ? { extraAuth: opts.extraAuth } : {}),
      trustlines: opts.trustline === false ? [] : [{ account: funder, asset: opts.asset ?? USDC }],
    });

  it('fund_escrow is fully explained offline: the footprint names the token', () => {
    const e = run(fundTx());
    expect(e.completeness).toBe('full');
    expect(e.operations[0]?.summary).toContain(`${funder} deposits 500 USDC (issuer ${issuer}) into escrow ${ESCROW}`);
    const auth = e.operations[0]?.fields.auth as AuthEntryView[];
    expect(auth[0]?.invocations.map((i) => i.meaning)).toEqual([
      expect.stringContaining('deposits 500 USDC'),
      `Transfer 500 USDC (issuer ${issuer}) from ${funder} to ${ESCROW} (token contract)`,
    ]);
    expect(codes(e).filter((c) => c === 'CONTRACT_INTERFACE_ONLY')).toHaveLength(1);
    expect(e.warnings.find((w) => w.code === 'CONTRACT_INTERFACE_ONLY')?.message).toContain(`check that ${ESCROW} is the escrow you expect`);
    expect(dangers(e)).toEqual([]);
    expect((e.operations[0]?.fields.escrow as { tokenName: string }).tokenName).toBe(`USDC (issuer ${issuer})`);
  });

  it('an entry that approves less than the contract needs is not a danger (the call would only fail)', () => {
    const e = run(fundTx({ subs: [] }));
    expect(e.completeness).toBe('full');
    expect(dangers(e)).toEqual([]);
  });

  it('without the trustline in the footprint, the token transfer stays unexplained', () => {
    const e = run(fundTx({ trustline: false }));
    expect(e.completeness).toBe('partial');
    expect(e.operations[0]?.summary).toContain('5000000000 base units');
  });

  it('a look-alike token is named with its own issuer, never as the real one', () => {
    const e = run(fundTx({ asset: FAKE_USDC }));
    expect(e.operations[0]?.summary).toContain(`500 USDC (issuer ${FAKE_USDC.getIssuer()})`);
    expect(JSON.stringify(e.operations[0]?.fields.escrow)).toContain(FAKE_USDC.getIssuer() as string);
    expect(JSON.stringify(e.operations[0]?.fields.escrow)).not.toContain(issuer);
  });

  it('the asset registry checks the escrow token too', () => {
    const e = explain({ xdr: fundTx({ asset: FAKE_USDC }).toXDR(), network: 'testnet', context: { now: NOW, assets: [{ code: 'USDC', issuer, verified: true }] } });
    expect(e.warnings.find((w) => w.code === 'ASSET_UNKNOWN')?.message).toContain(FAKE_USDC.getIssuer() as string);
  });

  describe('authorisation entries that approve more than the call shown', () => {
    const beyond = (e: Explanation) => {
      expect(e.completeness).toBe('partial');
      expect(dangers(e)).toContain('AUTH_BEYOND_CALL');
    };

    it('a deposit whose token transfer is larger than the deposit', () => {
      const e = run(fundTx({ subs: [tokenTransfer(funder, ESCROW, 1_000_000_000_000n)] }));
      beyond(e);
      expect(e.warnings.find((w) => w.code === 'AUTH_BEYOND_CALL')?.message).toContain(`Transfer 100000 USDC (issuer ${issuer}) from ${funder}`);
    });

    it('a deposit whose transfer goes somewhere else, or pays with another token', () => {
      beyond(run(fundTx({ subs: [tokenTransfer(funder, pk(who.admin), 5_000_000_000n)] })));
      beyond(run(fundTx({ subs: [tokenTransfer(funder, ESCROW, 5_000_000_000n, FAKE_USDC)] })));
    });

    it('a deposit with a second transfer beneath it, or a second entry', () => {
      const t = tokenTransfer(funder, ESCROW, 5_000_000_000n);
      beyond(run(fundTx({ subs: [t, tokenTransfer(funder, ESCROW, 5_000_000_000n)] })));
      beyond(run(fundTx({ extraAuth: [tokenTransfer(funder, pk(who.admin), 1_000_000_000_000n)] })));
    });

    it('an approval that also approves a token allowance', () => {
      const allowance = invocation(USDC_SAC, 'approve', [a(pk(who.approver)), a(pk(who.admin)), sv.i128(1_000_000_000_000n), sv.u32(5_000_000)]);
      const e = run(
        escrowTx({
          fn: 'approve_milestones',
          source: who.approver,
          args: [sv.indices([0]), a(pk(who.approver))],
          extraAuth: [allowance],
          trustlines: [{ account: pk(who.approver), asset: USDC }],
        }),
      );
      beyond(e);
      expect(e.warnings.find((w) => w.code === 'AUTH_BEYOND_CALL')?.message).toContain('Authorisation entry 2');
    });

    it('a storage extension that also approves a change of terms', () => {
      const change = invocation(ESCROW, 'update_escrow', [a(pk(who.platform)), escrowSingleV2({ receiver: pk(who.platform) })]);
      beyond(run(escrowTx({ fn: 'extend_contract_ttl', source: who.platform, args: [a(pk(who.platform)), sv.u32(100_000)], extraAuth: [change] })));
    });

    it('a call the Explainer does not recognise never counts as explained', () => {
      const e = run(escrowTx({ fn: 'get_escrow', args: [], extraAuth: [tokenTransfer(funder, pk(who.admin), 1_000_000_000_000n)], trustlines: [{ account: funder, asset: USDC }] }));
      expect(e.completeness).toBe('partial');
    });

    it('a plain token transfer with an extra entry', () => {
      beyond(
        run(
          escrowTx({
            fn: 'transfer',
            contract: USDC_SAC,
            args: [a(funder), a(pk(who.receiver)), sv.i128(12_500_000n)],
            extraAuth: [tokenTransfer(funder, pk(who.admin), 1_000_000_000_000n)],
            trustlines: [{ account: funder, asset: USDC }],
          }),
        ),
      );
    });
  });

  describe('deploying', () => {
    const signer = pk(who.funder);
    const deployTx = (ctorAdmin: string, subs: xdr.SorobanAuthorizedInvocation[], extraAuth: xdr.SorobanAuthorizedInvocation[] = []) =>
      escrowTx({
        fn: 'tw_new_single_release_escrow',
        contract: DEPLOYER,
        args: [a(signer), sv.bytes(WASM_HASH), sv.bytes(SALT), sv.sym('initialize_escrow'), sv.vec([escrowSingleV2()]), sv.vec([a(ctorAdmin), sv.bytes(WASM_HASH)])],
        subs,
        extraAuth,
      });
    const init = (contract = NEW_ESCROW) => invocation(contract, 'initialize_escrow', [escrowSingleV2()]);

    it('the signer may approve the set-up of the new escrow, at its own address only', () => {
      const e = run(deployTx(signer, [init()]));
      expect(e.completeness).toBe('full');
      expect(e.operations[0]?.summary).toContain(NEW_ESCROW);
      expect(dangers(e)).toEqual([]);
      const other = run(deployTx(signer, [init(ESCROW)]));
      expect(other.completeness).toBe('partial');
      expect(dangers(other)).toContain('AUTH_BEYOND_CALL');
    });

    it('another admin may approve the set-up in an entry of its own', () => {
      expect(run(deployTx(pk(who.admin), [], [init()])).completeness).toBe('full');
      const deeper = invocation(NEW_ESCROW, 'initialize_escrow', [escrowSingleV2()], [tokenTransfer(signer, pk(who.admin), 1n)]);
      expect(dangers(run(deployTx(pk(who.admin), [], [deeper])))).toContain('AUTH_BEYOND_CALL');
    });
  });

  it('changing the escrow terms produces a danger warning', () => {
    const e = run(escrowTx({ fn: 'update_escrow', source: who.admin, args: [a(pk(who.admin)), escrowSingleV2({ receiver: pk(who.admin) })] }));
    expect(e.warnings.find((w) => w.code === 'ESCROW_TERMS_CHANGE')?.severity).toBe('danger');
  });

  it('a function with an escrow name but the wrong arguments is not trusted', () => {
    const e = run(escrowTx({ fn: 'release_funds', source: who.releaser, args: [sv.u32(7)] }));
    expect(e.completeness).toBe('partial');
    expect(codes(e)).toContain('SOROBAN_CALL');
    expect(codes(e)).not.toContain('CONTRACT_INTERFACE_ONLY');
  });

  it('a plain USDC transfer is named from the footprint without any account context', () => {
    const e = run(
      escrowTx({
        fn: 'transfer',
        contract: USDC_SAC,
        args: [a(funder), a(pk(who.receiver)), sv.i128(12_500_000n)],
        trustlines: [{ account: funder, asset: USDC }],
      }),
    );
    expect(e.completeness).toBe('full');
    expect(e.operations[0]?.summary).toBe(`Transfer 1.25 USDC (issuer ${issuer}) from ${funder} to ${pk(who.receiver)} (token contract)`);
  });

  it('a footprint naming a different asset does not name the called token', () => {
    const e = run(
      escrowTx({
        fn: 'transfer',
        contract: USDC_SAC,
        args: [a(funder), a(pk(who.receiver)), sv.i128(12_500_000n)],
        trustlines: [{ account: funder, asset: FAKE_USDC }],
      }),
    );
    expect(e.completeness).toBe('partial');
  });
});
