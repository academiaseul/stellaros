/**
 * The vault-setup check on the signing page (src/setup-check.ts): the setup transaction must add
 * exactly the signers, weights and thresholds of the plan shown on screen, and do nothing else
 * (invariant 5), and the plan must keep the vault's safety rules, checked on the device. A hacked
 * server that shows the right people but builds a transaction with another key, or that weakens the
 * thresholds in both the plan and the transaction so far that a safety rule breaks, is stopped before
 * anything is signed. Thresholds lowered within the rules pass: the page checks the minimum rules, not
 * the compiler's exact choice.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { Account, Asset, Keypair, Networks, Operation, StrKey, TransactionBuilder, xdr, type Transaction } from '@stellar/stellar-sdk';
import { FakeChainAccess } from '@stellaros/chain-stellar';
import { createPgliteDb, migrate } from '@stellaros/db';
import { keyFingerprint, keyRegistrationMessage, sep53Sign } from '@stellaros/kernel';
import { checkSignerConfig, type DeviceClass, type SignerRole } from '@stellaros/policy';
import { KernelService } from '../../api/src/service.js';
import { VaultSetupService, type PlanMember } from '../../api/src/vault-setup.js';
import { planProblem, planRulesInWords, readSetupTransaction, setupPlanMismatch, setupRuleProblem, type SetupPlan, type SetupPlanSigner } from '../src/setup-check.js';
import { checkRound } from '../src/verify.js';

const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const temp = kp(1);
const [ana, ben, cy, safe, attacker] = [kp(2), kp(3), kp(4), kp(5), kp(66)].map((k) => k.publicKey()) as [string, string, string, string, string];
/** A plan that keeps every safety rule: two approvers of weight 2, an owner and a hardware cold backup of weight 3. */
const plan: SetupPlan = {
  thresholds: { low: 4, medium: 4, high: 6 },
  signers: [
    { key: ana, weight: 2, displayName: 'Ana', role: 'approver', device: 'ledger', personId: 'p-ana' },
    { key: ben, weight: 2, displayName: 'Ben', role: 'approver', device: 'external_wallet', personId: 'p-ben' },
    { key: cy, weight: 3, displayName: 'Cy', role: 'owner', device: 'in_app', personId: 'p-cy' },
    { key: safe, weight: 3, displayName: 'Safe', role: 'cold_backup', device: 'hardware_other', personId: 'p-safe' },
  ],
};

/** The operations VaultSetupService.build adds, in its order: each signer, then master weight 0 and the thresholds. */
const signerOp = (key: string, weight: number) => Operation.setOptions({ signer: { ed25519PublicKey: key, weight } });
const rulesOp = (t = plan.thresholds, masterWeight = 0) => Operation.setOptions({ masterWeight, lowThreshold: t.low, medThreshold: t.medium, highThreshold: t.high });
const honestOps = () => [...plan.signers.map((s) => signerOp(s.key, s.weight)), rulesOp()];

/** Built as VaultSetupService.build builds it, then decoded from the XDR as the signing page does (checkRound). */
function setupTx(ops: xdr.Operation[], source = temp.publicKey()): Transaction {
  const b = new TransactionBuilder(new Account(source, '500'), { fee: '1000', networkPassphrase: Networks.TESTNET });
  for (const op of ops) b.addOperation(op);
  const tx = b.setTimebounds(0, 1_791_000_900).build();
  return TransactionBuilder.fromXDR(tx.toXDR(), Networks.TESTNET) as Transaction;
}
const mismatch = (ops: xdr.Operation[], p: SetupPlan = plan, source = temp.publicKey()) => setupPlanMismatch(setupTx(ops), p, source);
const code = (key: string) => keyFingerprint(key);

describe('vault setup on the signing page: the transaction must match the plan on screen', () => {
  it('accepts the setup transaction of the real VaultSetupService.build, with the plan as GET /v1/vault-setup gives it', async () => {
    const db = await createPgliteDb();
    await migrate(db);
    const chain = new FakeChainAccess('testnet');
    const kernel = new KernelService({ db, chain });
    const vs = new VaultSetupService(db, chain, kernel, {
      fund: async (pub) => chain.addAccount({ address: pub, sequence: 500n, balanceStroops: 100_000_000_000n, masterWeight: 1, thresholds: { low: 0, medium: 0, high: 0 }, signers: [] }),
    });
    const org = await kernel.bootstrapOrg({ name: 'Acme', members: ['ana:approver', 'ben:approver', 'cy:owner', 'dee:admin', 'safe:admin'].map((s) => ({ displayName: s.split(':')[0]!, role: s.split(':')[1] as never })) });
    const pid = (n: string) => org.members.find((m) => m.displayName === n)!.personId;
    const keys = { ana: kp(2), ben: kp(3), cy: kp(4), dee: kp(6), safe: kp(5) };
    for (const [n, k] of Object.entries(keys))
      await kernel.registerSigningKey({ personId: pid(n), publicKey: k.publicKey(), deviceClass: n === 'safe' ? 'hardware_other' : 'ledger', proof: sep53Sign(k, keyRegistrationMessage(pid(n), k.publicKey())) });
    const members: PlanMember[] = [
      { personId: pid('ana'), publicKey: keys.ana.publicKey(), role: 'approver' },
      { personId: pid('ben'), publicKey: keys.ben.publicKey(), role: 'approver' },
      { personId: pid('cy'), publicKey: keys.cy.publicKey(), role: 'owner' },
      { personId: pid('dee'), publicKey: keys.dee.publicKey(), role: 'admin' },
      { personId: pid('safe'), publicKey: keys.safe.publicKey(), role: 'cold_backup' },
    ];
    const { ticket } = await vs.issueTicket(org.orgId, pid('cy'), 'operating', members);
    const info = JSON.parse(JSON.stringify(await vs.get(ticket))) as { plan: SetupPlan };
    const tempKey = Keypair.random();
    await vs.fund(ticket, tempKey.publicKey());
    const built = JSON.parse(JSON.stringify(await vs.build(ticket)));
    const check = checkRound(built);
    if (!check.ok) throw new Error(`checkRound: ${check.reason}`);
    expect(setupPlanMismatch(check.tx, info.plan, tempKey.publicKey())).toBeNull();
    const read = readSetupTransaction(check.tx, tempKey.publicKey());
    expect(read).toMatchObject({ ok: true, setup: { masterWeight: 0, thresholds: info.plan.thresholds } });
    expect(read.ok && read.setup.signers).toEqual(info.plan.signers.map((s) => ({ key: s.key, weight: s.weight })));
    // The same transaction against another temporary account is refused.
    expect(setupPlanMismatch(check.tx, info.plan, Keypair.random().publicKey())).toBe('it is for a different account');
    // The real plan keeps every rule, and the rules shown are worked out from its numbers.
    expect(planProblem(info.plan)).toBeNull();
    expect(planRulesInWords(info.plan)[0]).toBe(`Payments need signers with total weight ${info.plan.thresholds.medium}; no single person can pay alone.`);

    // Review finding CORRECT3-1: a hacked server keeps the honest people, keys and weights, but sends
    // thresholds 1/1/1 in the plan and builds a transaction that sets them. The two match each other,
    // and the plan is refused all the same: any one key could pay and change signers alone.
    const hacked: SetupPlan = { ...info.plan, thresholds: { low: 1, medium: 1, high: 1 } };
    const weak = setupTx([...hacked.signers.map((s) => signerOp(s.key, s.weight)), rulesOp(hacked.thresholds)], tempKey.publicKey());
    const first = hacked.signers[0]!;
    const reason = `the plan itself breaks a safety rule: ${first.displayName}'s key (key code ${code(first.key)}) has weight ${first.weight}, reaching the low threshold 1: one person could act alone`;
    expect(planProblem(hacked)).toBe(reason);
    expect(setupPlanMismatch(weak, hacked, tempKey.publicKey())).toBe(reason);
    // The policy checker agrees on those values.
    const policy = checkSignerConfig({ master: { key: tempKey.publicKey(), weight: 0 }, createdByStellarOS: true, thresholds: hacked.thresholds, signers: hacked.signers.map((s) => ({ key: s.key, weight: s.weight, role: s.role as SignerRole, device: s.device as DeviceClass, personId: s.personId!, kind: 'ed25519' as const })) });
    expect(policy.findings.filter((f) => f.severity === 'violation').map((f) => f.rule)).toContain('C2');
    await db.close();
  });

  it('accepts an honest transaction built the same way, also with the temporary account named as each operation\'s source', () => {
    expect(mismatch(honestOps())).toBeNull();
    const withSource = [
      ...plan.signers.map((s) => Operation.setOptions({ source: temp.publicKey(), signer: { ed25519PublicKey: s.key, weight: s.weight } })),
      Operation.setOptions({ source: temp.publicKey(), masterWeight: 0, lowThreshold: 4, medThreshold: 4, highThreshold: 6 }),
    ];
    expect(mismatch(withSource)).toBeNull();
    // The order of the signers does not matter; the rules come last.
    expect(mismatch([...honestOps().slice(0, 4).reverse(), rulesOp()])).toBeNull();
  });

  it('refuses one key swapped (the attack: the right people on screen, another key in the bytes)', () => {
    const ops = honestOps();
    ops[1] = signerOp(attacker, 2);
    expect(mismatch(ops)).toBe(`it adds a key that is not in the plan (key code ${code(attacker)})`);
  });

  it('refuses one weight changed', () => {
    const ops = honestOps();
    ops[3] = signerOp(safe, 4);
    expect(mismatch(ops)).toBe(`Safe's key (key code ${code(safe)}) gets weight 4, not the planned 3`);
  });

  it('refuses a threshold changed', () => {
    expect(mismatch([...honestOps().slice(0, 4), rulesOp({ low: 4, medium: 4, high: 4 })])).toBe('thresholds low 4, medium 4, high 4 instead of the planned 4, 4, 6');
  });

  it('refuses a temporary key that keeps weight (masterWeight 1)', () => {
    expect(mismatch([...honestOps().slice(0, 4), rulesOp(plan.thresholds, 1)])).toBe('the temporary key keeps weight 1 (it must become 0)');
  });

  it('refuses an extra signer', () => {
    expect(mismatch([signerOp(attacker, 1), ...honestOps()])).toBe(`it adds a key that is not in the plan (key code ${code(attacker)})`);
  });

  it('refuses a missing signer', () => {
    const ops = honestOps();
    ops.splice(1, 1);
    expect(mismatch(ops)).toBe(`Ben's key (key code ${code(ben)}) is missing`);
  });

  it('refuses a duplicate signer, in the transaction or in the plan', () => {
    expect(mismatch([signerOp(ana, 4), ...honestOps()])).toBe(`it adds the same key twice (key code ${code(ana)})`);
    expect(mismatch([signerOp(ana, 1), ...honestOps()])).toBe(`it adds the same key twice (key code ${code(ana)})`);
    expect(mismatch(honestOps(), { ...plan, signers: [...plan.signers, plan.signers[0]!] })).toBe(`the plan itself lists the same key twice (key code ${code(ana)})`);
  });

  it('refuses a signer that is not an ordinary account key (pre-authorised transaction, hash, signed payload)', () => {
    const signedPayload = StrKey.encodeSignedPayload(new xdr.SignerKeyEd25519SignedPayload({ ed25519: kp(9).rawPublicKey(), payload: Buffer.alloc(4, 1) }).toXDR());
    for (const signer of [
      { preAuthTx: Buffer.alloc(32, 7), weight: 8 },
      { sha256Hash: Buffer.alloc(32, 7), weight: 8 },
      { ed25519SignedPayload: signedPayload, weight: 8 },
    ])
      expect(mismatch([Operation.setOptions({ signer }), ...honestOps()])).toBe('operation 1 adds a signer that is not an ordinary account key');
  });

  it('refuses an extra payment operation', () => {
    const pay = Operation.payment({ destination: attacker, asset: Asset.native(), amount: '1' });
    expect(mismatch([...honestOps(), pay])).toBe('operation 6 is a payment operation, not a signer or rules setting');
    expect(mismatch([pay, ...honestOps()])).toBe('operation 1 is a payment operation, not a signer or rules setting');
  });

  it('refuses a home domain, flags or an inflation destination, on their own or with a signer or the rules', () => {
    expect(mismatch([...honestOps().slice(0, 4), Operation.setOptions({ homeDomain: 'evil.example' }), rulesOp()])).toBe('operation 5 sets a home domain');
    expect(mismatch([...honestOps().slice(0, 4), Operation.setOptions({ homeDomain: '' }), rulesOp()])).toBe('operation 5 sets a home domain');
    expect(mismatch([...honestOps().slice(0, 4), Operation.setOptions({ masterWeight: 0, lowThreshold: 4, medThreshold: 4, highThreshold: 6, setFlags: 1 })])).toBe('operation 5 sets account flags');
    expect(mismatch([...honestOps().slice(0, 4), Operation.setOptions({ masterWeight: 0, lowThreshold: 4, medThreshold: 4, highThreshold: 6, clearFlags: 2 })])).toBe('operation 5 sets account flags');
    expect(mismatch([...honestOps().slice(0, 4), Operation.setOptions({ inflationDest: attacker, masterWeight: 0, lowThreshold: 4, medThreshold: 4, highThreshold: 6 })])).toBe('operation 5 sets an inflation destination');
    expect(mismatch([Operation.setOptions({ signer: { ed25519PublicKey: ana, weight: 4 }, homeDomain: 'evil.example' }), ...honestOps().slice(1)])).toBe('operation 1 also sets a home domain');
    expect(mismatch([Operation.setOptions({ signer: { ed25519PublicKey: ana, weight: 4 }, masterWeight: 0 }), ...honestOps().slice(1)])).toBe("operation 1 also sets the temporary key's weight");
  });

  it('refuses an operation on another account, and a transaction from another account', () => {
    const ops = honestOps();
    ops[2] = Operation.setOptions({ source: attacker, signer: { ed25519PublicKey: cy, weight: 4 } });
    expect(mismatch(ops)).toBe('operation 3 acts on another account');
    expect(setupPlanMismatch(setupTx(honestOps(), kp(77).publicKey()), plan, temp.publicKey())).toBe('it is for a different account');
  });

  it('refuses rules that are missing, incomplete, set twice or not last', () => {
    expect(mismatch(honestOps().slice(0, 4))).toBe("no operation sets the thresholds and the temporary key's weight");
    expect(mismatch([...honestOps().slice(0, 4), Operation.setOptions({ masterWeight: 0, lowThreshold: 4, medThreshold: 4 })])).toBe("operation 5 does not set every threshold and the temporary key's weight");
    expect(mismatch([...honestOps(), rulesOp()])).toBe('more than one operation sets the rules');
    expect(mismatch([rulesOp(), ...honestOps().slice(0, 4)])).toBe('a signer is added after the rules are set');
  });
});

describe('vault setup on the signing page: the safety rules are checked on the device (review findings CORRECT3-1, HONESTY3-1)', () => {
  const withRules = (thresholds: SetupPlan['thresholds'], signers: SetupPlanSigner[] = plan.signers): SetupPlan => ({ thresholds, signers });
  const opsFor = (p: SetupPlan) => [...p.signers.map((s) => signerOp(s.key, s.weight)), rulesOp(p.thresholds)];

  it('refuses weakened thresholds even when the plan and the transaction agree', () => {
    const weak = withRules({ low: 1, medium: 1, high: 1 });
    expect(mismatch(opsFor(weak), weak)).toBe(`the plan itself breaks a safety rule: Ana's key (key code ${code(ana)}) has weight 2, reaching the low threshold 1: one person could act alone`);
    // The reviewer's second case: three keys of weight 1, payments at 1, signer changes at 2.
    const three = withRules({ low: 1, medium: 1, high: 2 }, [
      { key: ana, weight: 1, displayName: 'Ana', role: 'approver', device: 'ledger', personId: 'p-ana' },
      { key: ben, weight: 1, displayName: 'Ben', role: 'approver', device: 'ledger', personId: 'p-ben' },
      { key: safe, weight: 1, displayName: 'Safe', role: 'cold_backup', device: 'hardware_other', personId: 'p-safe' },
    ]);
    expect(mismatch(opsFor(three), three)).toBe(`the plan itself breaks a safety rule: Ana's key (key code ${code(ana)}) has weight 1, reaching the low threshold 1: one person could act alone`);
  });

  it('refuses each rule broken, in plain words', () => {
    const t = plan.thresholds;
    const s = plan.signers;
    const set = (i: number, over: Partial<SetupPlanSigner>) => s.map((x, j) => (j === i ? { ...x, ...over } : x));
    expect(setupRuleProblem({ low: 0, medium: 4, high: 6 }, s)).toBe('thresholds low 0, medium 4, high 6 are not valid (each must be 1 to 255, with low ≤ medium ≤ high)');
    expect(setupRuleProblem({ low: 5, medium: 4, high: 6 }, s)).toBe('thresholds low 5, medium 4, high 6 are not valid (each must be 1 to 255, with low ≤ medium ≤ high)');
    expect(setupRuleProblem({ low: 4, medium: 4, high: 11 }, s)).toBe('all keys together have weight 10, below the signer-change threshold 11: signer changes would be impossible');
    expect(setupRuleProblem({ low: 4, medium: 4, high: 8 }, s)).toBe('losing the heaviest key (weight 3) would leave weight 7, below the signer-change threshold 8: one lost device would lock signer changes');
    expect(setupRuleProblem(t, set(1, { personId: 'p-ana' }))).toBe(`one person's keys (Ana's key (key code ${code(ana)}), Ben's key (key code ${code(ben)})) have weight 4, reaching the low threshold 4: one person could act alone`);
    expect(setupRuleProblem(t, set(0, { device: 'in_app' }))).toBe('the in-app keys together have weight 5, reaching the low threshold 4: keys kept in this signing page could act without an independent device');
    expect(setupRuleProblem({ low: 5, medium: 5, high: 6 }, set(2, { role: 'approver', device: 'ledger', weight: 2 }))).toBe('the approvers together have weight 6, reaching the signer-change threshold 6: approvers alone could change signers');
    expect(setupRuleProblem(t, set(3, { device: 'external_wallet' }))).toBe('it has no cold-backup key of a hardware type');
    expect(setupRuleProblem(t, set(3, { role: 'admin' }))).toBe('it has no cold-backup key of a hardware type');
    // Three in-app keys of weight 1 (3 < low 4) and two others of weight 2: losing any one key is fine, losing all in-app keys at once is not.
    const inApp = [ana, ben, attacker].map((key, i) => ({ key, weight: 1, role: 'approver', device: 'in_app', personId: `p${i}` }));
    const others = [{ key: cy, weight: 2, role: 'owner', device: 'ledger', personId: 'p-cy' }, { key: safe, weight: 2, role: 'cold_backup', device: 'hardware_other', personId: 'p-safe' }];
    expect(setupRuleProblem({ low: 4, medium: 4, high: 5 }, [...inApp, ...others])).toBe('without the in-app keys the others have weight 4, below the signer-change threshold 5: if this signing page became unavailable, signer changes would be impossible');
    expect(setupRuleProblem(t, set(0, { role: 'boss' }))).toBe(`Ana's key (key code ${code(ana)}) has no known role`);
    const { device: _, ...noDevice } = s[0]!;
    expect(setupRuleProblem(t, [noDevice, ...s.slice(1)])).toBe(`Ana's key (key code ${code(ana)}) has no known device type`);
    expect(setupRuleProblem(t, set(0, { device: 'server' }))).toBe(`Ana's key (key code ${code(ana)}) has no known device type`);
    const many = Array.from({ length: 21 }, (_, i) => ({ key: kp(100 + i).publicKey(), weight: 1, role: 'approver', device: 'ledger', personId: `p${i}` }));
    expect(setupRuleProblem(t, many)).toBe('it has 21 signers, more than the network allows (20)');
    expect(setupRuleProblem(t, s)).toBeNull();
  });

  it('agrees with the policy checker (checkSignerConfig) on random setups', () => {
    const roles: SignerRole[] = ['owner', 'admin', 'approver', 'cold_backup'];
    const devices: DeviceClass[] = ['ledger', 'hardware_other', 'external_wallet', 'in_app', 'stellaros_service'];
    type Setup = { thresholds: SetupPlan['thresholds']; signers: (SetupPlanSigner & { role: SignerRole; device: DeviceClass; personId: string })[] };
    // Anything at all (almost always unsafe)...
    const anySetup: fc.Arbitrary<Setup> = fc
      .record({
        t: fc.tuple(fc.integer({ min: 0, max: 16 }), fc.integer({ min: 0, max: 16 }), fc.integer({ min: 0, max: 30 })),
        raw: fc.array(fc.record({ weight: fc.integer({ min: 1, max: 9 }), role: fc.constantFrom(...roles), device: fc.constantFrom(...devices), person: fc.integer({ min: 0, max: 4 }) }), { minLength: 1, maxLength: 7 }),
      })
      .map(({ t: [low, medium, high], raw }) => ({ thresholds: { low, medium, high }, signers: raw.map((x, i) => ({ key: `K${i}`, weight: x.weight, role: x.role, device: x.device, personId: `p${x.person}` })) }));
    // ...and setups shaped like the compiler's (n approvers of weight a, heavier owner/admin/backup keys
    // of weight b in [a, 2a), payments at 2a), often safe, with at most one small change near a limit.
    const nearSafe: fc.Arbitrary<Setup> = fc
      .record({
        n: fc.integer({ min: 2, max: 4 }),
        h: fc.integer({ min: 2, max: 3 }),
        a: fc.integer({ min: 1, max: 5 }),
        bOff: fc.nat(),
        highOff: fc.nat(),
        devices: fc.array(fc.constantFrom<DeviceClass>('ledger', 'hardware_other', 'external_wallet', 'external_wallet', 'in_app'), { minLength: 7, maxLength: 7 }),
        tweak: fc.option(fc.record({ what: fc.constantFrom('low', 'medium', 'high', 'weight', 'device', 'role', 'person'), i: fc.nat(), d: fc.constantFrom(-1, 1), device: fc.constantFrom(...devices), role: fc.constantFrom(...roles) })),
      })
      .map(({ n, h, a, bOff, highOff, devices: dev, tweak }) => {
        const b = a + (bOff % a);
        const signers: Setup['signers'] = [
          ...Array.from({ length: n }, (_, i) => ({ key: `A${i}`, weight: a, role: 'approver' as const, device: dev[i]!, personId: `pa${i}` })),
          ...Array.from({ length: h }, (_, j) => ({ key: `H${j}`, weight: b, role: j === 0 ? ('cold_backup' as const) : j === 1 ? ('owner' as const) : ('admin' as const), device: j === 0 ? 'ledger' : dev[n + j]!, personId: `ph${j}` })),
        ];
        const lo = Math.max(2 * a, n * a + 1);
        const hi = n * a + h * b - b;
        const thresholds = { low: 2 * a, medium: 2 * a, high: hi >= lo ? lo + (highOff % (hi - lo + 1)) : lo };
        if (tweak) {
          const s = signers[tweak.i % signers.length]!;
          if (tweak.what === 'low' || tweak.what === 'medium' || tweak.what === 'high') thresholds[tweak.what] += tweak.d;
          else if (tweak.what === 'weight') s.weight = Math.max(1, s.weight + tweak.d);
          else if (tweak.what === 'device') s.device = tweak.device;
          else if (tweak.what === 'role') s.role = tweak.role;
          else s.personId = signers[(tweak.i + 1) % signers.length]!.personId;
        }
        return { thresholds, signers };
      });
    let kept = 0;
    let refused = 0;
    fc.assert(
      fc.property(fc.oneof(anySetup, nearSafe), ({ thresholds, signers }) => {
        const mine = setupRuleProblem(thresholds, signers);
        const policy = checkSignerConfig({ master: { key: 'M', weight: 0 }, createdByStellarOS: true, thresholds, signers: signers.map((x) => ({ ...x, kind: 'ed25519' as const })) });
        expect(mine === null, `${JSON.stringify({ thresholds, signers })}: ${mine} / ${JSON.stringify(policy.findings)}`).toBe(policy.ok);
        if (policy.ok) kept++;
        else refused++;
      }),
      { numRuns: 4000 },
    );
    // Both answers really occur, many times each.
    expect(kept).toBeGreaterThan(300);
    expect(refused).toBeGreaterThan(300);
  });

  it("refuses a plan that lists this page's own in-app key as another type (review finding SETUP4-2)", () => {
    // Cy's key is the in-app key on this device. A hacked server lists it as a Ledger cold backup and
    // Safe's real hardware key as an admin's wallet key: the rules hold on the labels alone...
    const lying: SetupPlan = {
      thresholds: { low: 4, medium: 4, high: 6 },
      signers: [
        { key: ana, weight: 2, displayName: 'Ana', role: 'approver', device: 'external_wallet', personId: 'p-ana' },
        { key: ben, weight: 2, displayName: 'Ben', role: 'approver', device: 'external_wallet', personId: 'p-ben' },
        { key: cy, weight: 3, displayName: 'Cy', role: 'cold_backup', device: 'ledger', personId: 'p-cy' },
        { key: safe, weight: 3, displayName: 'Safe', role: 'admin', device: 'external_wallet', personId: 'p-safe' },
      ],
    };
    expect(planProblem(lying)).toBeNull();
    // ...but this page knows Cy's key is an in-app key, and with its true type the plan breaks C5.
    const why = `the plan lists the key on this device (key code ${code(cy)}) as Ledger, but it is an in-app key`;
    expect(planProblem(lying, cy)).toBe(why);
    expect(mismatch(opsFor(lying), lying)).toBeNull();
    expect(setupPlanMismatch(setupTx(opsFor(lying)), lying, temp.publicKey(), cy)).toBe(why);
    const truth = { ...lying, signers: lying.signers.map((s) => (s.key === cy ? { ...s, device: 'in_app' } : s)) };
    expect(planProblem(truth, cy)).toBe('the plan itself breaks a safety rule: it has no cold-backup key of a hardware type');
    expect(checkSignerConfig({ master: { key: 'M', weight: 0 }, createdByStellarOS: true, thresholds: truth.thresholds, signers: truth.signers.map((s) => ({ ...s, kind: 'ed25519' as const, role: s.role as SignerRole, device: s.device as DeviceClass, personId: s.personId! })) }).ok).toBe(false);
    // Any other type for it is refused too; listed as an in-app key, or not in the plan at all, it is fine.
    for (const [device, words] of [['hardware_other', 'hardware key'], ['external_wallet', 'Freighter or other wallet']] as const)
      expect(planProblem({ ...plan, signers: plan.signers.map((s) => (s.key === cy ? { ...s, device } : s)) }, cy)).toBe(`the plan lists the key on this device (key code ${code(cy)}) as ${words}, but it is an in-app key`);
    expect(planProblem(plan, cy)).toBeNull();
    expect(planProblem(plan, attacker)).toBeNull();
    expect(setupPlanMismatch(setupTx(honestOps()), plan, temp.publicKey(), cy)).toBeNull();
  });

  it('describes the rules from the plan\'s own numbers', () => {
    expect(planRulesInWords(plan)).toEqual([
      'Payments need signers with total weight 4; no single person can pay alone.',
      'Signer changes need total weight 6, more than all approvers together (4).',
      'Losing any single key still leaves signer changes possible.',
      'In-app keys can never pay on their own, and the other keys can change signers without them.',
      'There is a cold-backup key listed as hardware (see its type below).',
      'Thresholds: low 4, medium 4, high 6. All keys together: weight 10.',
    ]);
  });
});
