import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  checkSignerChange,
  checkSignerConfig,
  compileVaultPlan,
  type CheckOptions,
  type DeviceClass,
  type PlannedSigner,
  type SignerConfig,
  type SignerKind,
  type SignerRole,
} from '../src/index.js';

const K = (n: number) => `G${String(n).padStart(55, 'A')}`;

/** The worked example: approvers 2+2, owner 3, admin 3, cold backup 3; low 4, medium 4, high 8. */
const workedExample: SignerConfig = {
  master: { key: K(0), weight: 0 },
  createdByStellarOS: true,
  thresholds: { low: 4, medium: 4, high: 8 },
  signers: [
    { key: K(1), weight: 2, role: 'approver', device: 'in_app', kind: 'ed25519', personId: 'ana' },
    { key: K(2), weight: 2, role: 'approver', device: 'ledger', kind: 'ed25519', personId: 'ben' },
    { key: K(3), weight: 3, role: 'owner', device: 'ledger', kind: 'ed25519', personId: 'cy' },
    { key: K(4), weight: 3, role: 'admin', device: 'ledger', kind: 'ed25519', personId: 'dee' },
    { key: K(5), weight: 3, role: 'cold_backup', device: 'hardware_other', kind: 'ed25519', personId: 'safe' },
  ],
};

const rules = (cfg: SignerConfig, opts = {}) =>
  checkSignerConfig(cfg, opts).findings.filter((f) => f.severity === 'violation').map((f) => f.rule);

describe('checkSignerConfig: the worked example', () => {
  it('passes', () => {
    expect(checkSignerConfig(workedExample)).toEqual({ ok: true, findings: [] });
  });

  it('C3: a second in-app approver lets StellarOS software reach low', () => {
    const cfg = structuredClone(workedExample);
    cfg.signers[1]!.device = 'in_app';
    expect(rules(cfg)).toContain('C3');
  });

  it('C2: one person holding two keys could pay alone', () => {
    const cfg = structuredClone(workedExample);
    cfg.signers[1]!.personId = 'ana';
    expect(rules(cfg)).toContain('C2');
  });

  it('C1: removing the cold backup makes one lost key fatal', () => {
    const cfg = structuredClone(workedExample);
    cfg.signers = cfg.signers.filter((s) => s.role !== 'cold_backup');
    expect(rules(cfg)).toEqual(expect.arrayContaining(['C1', 'C5']));
  });

  it('C4: approvers must not reach high', () => {
    const cfg = structuredClone(workedExample);
    cfg.signers.push(
      { key: K(6), weight: 2, role: 'approver', device: 'ledger', kind: 'ed25519', personId: 'eve' },
      { key: K(7), weight: 2, role: 'approver', device: 'external_wallet', kind: 'ed25519', personId: 'fay' },
    );
    expect(rules(cfg)).toContain('C4');
  });

  it('C6: created vaults must zero the master key; imported ones only get a warning', () => {
    const created = { ...structuredClone(workedExample), master: { key: K(0), weight: 1 } };
    expect(rules(created)).toContain('C6');
    const imported = { ...created, createdByStellarOS: false };
    const report = checkSignerConfig(imported);
    expect(report.findings.find((f) => f.rule === 'C6')?.severity).toBe('warning');
  });

  it('C7: hash(x) and pre-auth signers need Owner approval', () => {
    const cfg = structuredClone(workedExample);
    cfg.signers.push({ key: K(8), weight: 1, role: 'approver', device: 'external_wallet', kind: 'hash_x', personId: 'gil' });
    expect(rules(cfg)).toContain('C7');
    expect(rules(cfg, { ownerApprovedNonEd25519: true })).not.toContain('C7');
  });

  it('C8: StellarOS-held keys are never allowed', () => {
    const cfg = structuredClone(workedExample);
    cfg.signers.push({ key: K(9), weight: 1, role: 'approver', device: 'stellaros_service', kind: 'ed25519', personId: 'sos' });
    expect(rules(cfg)).toContain('C8');
    const viaOpts = structuredClone(workedExample);
    expect(rules(viaOpts, { stellarOSKeys: new Set([K(2)]) })).toContain('C8');
  });

  it('C0: rejects zero thresholds and inverted ordering', () => {
    expect(rules({ ...workedExample, thresholds: { low: 0, medium: 4, high: 8 } })).toContain('C0');
    expect(rules({ ...workedExample, thresholds: { low: 4, medium: 9, high: 8 } })).toContain('C0');
  });

  it('C9: more than 20 additional signers is rejected', () => {
    const cfg = structuredClone(workedExample);
    for (let i = 10; i < 30; i++)
      cfg.signers.push({ key: K(i), weight: 0, role: 'approver', device: 'ledger', kind: 'ed25519', personId: `p${i}` });
    expect(rules(cfg)).toContain('C9');
  });
});

describe('checkSignerChange (C10)', () => {
  it('rejects a change the current signers cannot authorise', () => {
    const broken = { ...structuredClone(workedExample), thresholds: { low: 4, medium: 4, high: 200 } };
    expect(checkSignerChange(broken, workedExample).findings.map((f) => f.rule)).toContain('C10');
    expect(checkSignerChange(workedExample, workedExample).ok).toBe(true);
  });
});

/**
 * The counter-example behind decision D8: 10 signers of weight 1, three of them in-app approvers,
 * thresholds 4/4/8. It passed C0–C10, yet without the in-app keys only 7 ≤ high 8 remains, so the
 * team could no longer change signers or merge the account if our signing page disappeared.
 */
const tenSigners: SignerConfig = {
  master: { key: K(0), weight: 0 },
  createdByStellarOS: true,
  thresholds: { low: 4, medium: 4, high: 8 },
  signers: (
    [
      ['in_app', 'approver'], ['in_app', 'approver'], ['in_app', 'approver'],
      ['ledger', 'owner'], ['ledger', 'owner'], ['ledger', 'admin'], ['ledger', 'admin'],
      ['external_wallet', 'admin'], ['external_wallet', 'admin'], ['ledger', 'cold_backup'],
    ] as [DeviceClass, SignerRole][]
  ).map(([device, role], i) => ({ key: K(i + 1), weight: 1, role, device, kind: 'ed25519' as const, personId: `p${i + 1}` })),
};

describe('C11: the keys outside our software can still change signers without us', () => {
  it('flags the 10-signer counter-example (3 in-app approvers, 7 other keys, thresholds 4/4/8) and nothing else', () => {
    const report = checkSignerConfig(tenSigners);
    expect(report.ok).toBe(false);
    expect(report.findings.map((f) => [f.rule, f.severity])).toEqual([['C11', 'violation']]);
    expect(report.findings[0]!.message).toMatch(/total 7, below high threshold 8/);
    expect(report.findings[0]!.message).not.toMatch(/stellar ?os/i);
  });

  it('is a violation for imported vaults too (like C1, unlike C6), so the import is read-only', () => {
    const imported = { ...structuredClone(tenSigners), createdByStellarOS: false };
    expect(rules(imported)).toEqual(['C11']);
  });

  it('passes once the keys outside our software reach high on their own', () => {
    const fixed = structuredClone(tenSigners);
    fixed.signers[0]!.device = 'external_wallet'; // 8 ≥ 8 outside our software
    expect(checkSignerConfig(fixed)).toEqual({ ok: true, findings: [] });
    const lowerHigh = { ...structuredClone(tenSigners), thresholds: { low: 4, medium: 4, high: 7 } };
    expect(rules(lowerHigh)).toEqual([]);
  });

  it('holds for the worked example (in-app 2; the other keys total 11 ≥ high 8)', () => {
    expect(checkSignerConfig(workedExample).findings.some((f) => f.rule === 'C11')).toBe(false);
  });

  it('counts every key inside our software: in-app, and non-ed25519 signers it produced', () => {
    const cfg = structuredClone(tenSigners);
    cfg.signers[0]!.device = 'external_wallet';
    expect(rules(cfg)).toEqual([]);
    cfg.signers[3] = { ...cfg.signers[3]!, kind: 'hash_x', originatedInStellarOS: true };
    expect(rules(cfg, { ownerApprovedNonEd25519: true })).toEqual(['C11']);
    cfg.signers[3]!.originatedInStellarOS = false;
    expect(rules(cfg, { ownerApprovedNonEd25519: true })).toEqual([]);
  });

  it("counts an imported vault's own master key as a customer key outside our software, unless it is in-app", () => {
    const imported: SignerConfig = { ...structuredClone(tenSigners), createdByStellarOS: false, master: { key: K(0), weight: 1 } };
    const report = checkSignerConfig(imported);
    expect(report.ok).toBe(true); // 7 + master 1 = 8 ≥ 8
    expect(report.findings.map((f) => [f.rule, f.severity])).toEqual([['C6', 'warning']]);
    // An in-app master key is one more key inside our software (here also C3: 4 in-app weight ≥ low 4).
    expect(rules({ ...imported, master: { key: K(0), weight: 1, device: 'in_app' } })).toEqual(['C3', 'C11']);
  });

  it('never counts keys held by the vault service as keys outside our software', () => {
    const cfg = structuredClone(tenSigners);
    cfg.signers.push({ key: K(30), weight: 1, role: 'admin', device: 'ledger', kind: 'ed25519', personId: 'p30' });
    expect(rules(cfg)).toEqual([]); // 8 ≥ 8
    expect(rules(cfg, { stellarOSKeys: new Set([K(30)]) })).toEqual(expect.arrayContaining(['C8', 'C11']));
  });

  it('leaves vaults with no key in our software to C1', () => {
    const cfg = { ...structuredClone(workedExample), thresholds: { low: 4, medium: 4, high: 14 } };
    cfg.signers[0]!.device = 'ledger';
    expect(rules(cfg)).toEqual(['C1']);
  });

  it('checkSignerChange rejects a change that breaks it and allows the change that repairs it', () => {
    const fixed = structuredClone(tenSigners);
    fixed.signers[0]!.device = 'external_wallet';
    fixed.signers[0]!.key = K(20); // the in-app key replaced by a wallet key
    expect(checkSignerChange(fixed, tenSigners).findings.map((f) => f.rule)).toEqual(['C11']);
    expect(checkSignerChange(tenSigners, fixed)).toEqual({ ok: true, findings: [] });
  });
});

describe('compileVaultPlan', () => {
  it('reproduces the worked example for a five-person team', () => {
    const plan = compileVaultPlan(
      [
        { key: K(1), personId: 'ana', role: 'approver', device: 'in_app' },
        { key: K(2), personId: 'ben', role: 'approver', device: 'ledger' },
        { key: K(3), personId: 'cy', role: 'owner', device: 'ledger' },
        { key: K(4), personId: 'dee', role: 'admin', device: 'ledger' },
        { key: K(5), personId: 'safe', role: 'cold_backup', device: 'hardware_other' },
      ],
      { masterKey: K(0), createdByStellarOS: true },
    );
    expect(plan.config.thresholds).toEqual({ low: 4, medium: 4, high: 8 });
    expect(plan.config.signers.map((s) => s.weight)).toEqual([2, 2, 3, 3, 3]);
    expect(plan.tier).toBe('two_of_three');
    expect(plan.report.ok).toBe(true);
  });

  it('scales weights up for larger approver pools', () => {
    const members: { key: string; personId: string; role: SignerRole; device: DeviceClass }[] = [1, 2, 3, 4, 5, 6, 7].map((i) => ({
      key: K(i),
      personId: `a${i}`,
      role: 'approver',
      device: 'ledger',
    }));
    members.push({ key: K(8), personId: 'own', role: 'owner', device: 'ledger' });
    members.push({ key: K(9), personId: 'safe', role: 'cold_backup', device: 'hardware_other' });
    const plan = compileVaultPlan(members, { masterKey: K(0), createdByStellarOS: true });
    expect(plan.report.ok).toBe(true);
  });

  it('refuses a team with only approvers and one backup key (C1 and C4 cannot both hold)', () => {
    expect(() =>
      compileVaultPlan(
        [
          { key: K(1), personId: 'a', role: 'approver', device: 'ledger' },
          { key: K(2), personId: 'b', role: 'approver', device: 'ledger' },
          { key: K(5), personId: 'safe', role: 'cold_backup', device: 'hardware_other' },
        ],
        { masterKey: K(0), createdByStellarOS: true },
      ),
    ).toThrow(/at least two owner\/admin\/backup/);
  });

  it('finds a plan for the browser demo team (apps/demo-web/src/backend.ts CAST) that keeps C11', () => {
    // As the demo story selects them: Ana approves with an in-app phone key, Ben with a Ledger,
    // Cy (owner) on a Ledger, Safe marked cold backup on other hardware. Pam has no key.
    const plan = compileVaultPlan(
      [
        { key: K(1), personId: 'ana', role: 'approver', device: 'in_app' },
        { key: K(2), personId: 'ben', role: 'approver', device: 'ledger' },
        { key: K(3), personId: 'cy', role: 'owner', device: 'ledger' },
        { key: K(4), personId: 'safe', role: 'cold_backup', device: 'hardware_other' },
      ],
      { masterKey: K(0), createdByStellarOS: true },
    );
    expect(plan.config.thresholds).toEqual({ low: 2, medium: 2, high: 3 });
    expect(plan.config.signers.map((s) => s.weight)).toEqual([1, 1, 1, 1]);
    expect(plan.tier).toBe('one_heavy');
    expect(plan.report).toEqual({ ok: true, findings: [] });
    const outside = plan.config.signers.filter((s) => s.device !== 'in_app').reduce((t, s) => t + s.weight, 0);
    expect(outside).toBeGreaterThanOrEqual(plan.config.thresholds.high);
    // The vault-setup flow re-checks the created vault through the import path (createdByStellarOS false).
    expect(checkSignerConfig({ ...plan.config, createdByStellarOS: false }).ok).toBe(true);
  });

  it('refuses a team where two in-app keys would reach a quorum', () => {
    expect(() =>
      compileVaultPlan(
        [
          { key: K(1), personId: 'a', role: 'approver', device: 'in_app' },
          { key: K(2), personId: 'b', role: 'approver', device: 'in_app' },
          { key: K(3), personId: 'own', role: 'owner', device: 'ledger' },
          { key: K(5), personId: 'safe', role: 'cold_backup', device: 'ledger' },
        ],
        { masterKey: K(0), createdByStellarOS: true },
      ),
    ).toThrow(/independent devices/);
  });
});

// ---------------------------------------------------------------------------------------------
// Independent oracle: brute-force every subset of keys. If the checker says ok, the security
// properties must hold for every possible group of signers.

const roleArb = fc.constantFrom<SignerRole>('owner', 'admin', 'approver', 'cold_backup');
const deviceArb = fc.constantFrom<DeviceClass>('ledger', 'hardware_other', 'external_wallet', 'in_app');

const configArb: fc.Arbitrary<SignerConfig> = fc
  .record({
    signers: fc.array(
      fc.record({ weight: fc.integer({ min: 0, max: 8 }), role: roleArb, device: deviceArb, person: fc.integer({ min: 0, max: 5 }) }),
      { minLength: 2, maxLength: 9 },
    ),
    t: fc.array(fc.integer({ min: 1, max: 30 }), { minLength: 3, maxLength: 3 }),
  })
  .map(({ signers, t }) => {
    const [low, medium, high] = [...t].sort((x, y) => x - y) as [number, number, number];
    return {
      master: { key: K(0), weight: 0 },
      createdByStellarOS: true,
      thresholds: { low, medium, high },
      signers: signers.map(
        (s, i): PlannedSigner => ({ key: K(i + 1), weight: s.weight, role: s.role, device: s.device, kind: 'ed25519', personId: `p${s.person}` }),
      ),
    };
  });

function* subsets<T>(xs: T[]): Generator<T[]> {
  for (let mask = 1; mask < 1 << xs.length; mask++) yield xs.filter((_, i) => mask & (1 << i));
}

/** Brute force: does some group of these keys reach the threshold? */
const someGroupReaches = <T extends { weight: number }>(keys: T[], threshold: number): boolean => {
  for (const group of subsets(keys)) if (group.reduce((t, s) => t + s.weight, 0) >= threshold) return true;
  return false;
};

describe('property: checker soundness against a brute-force oracle', () => {
  it('ok ⇒ no person alone, no StellarOS-software-only group, no approver-only group reaches the thresholds, and high survives any single loss and the loss of every in-app key', () => {
    fc.assert(
      fc.property(configArb, (cfg) => {
        const report = checkSignerConfig(cfg);
        const keys = cfg.signers.filter((s) => s.weight > 0);
        const { low, high } = cfg.thresholds;
        // C11, both directions: some group with no in-app key can change signers, or the checker says so.
        const inApp = keys.filter((s) => s.device === 'in_app');
        const exitPossible = someGroupReaches(keys.filter((s) => s.device !== 'in_app'), high);
        const flagged = report.findings.some((f) => f.rule === 'C11');
        if (!exitPossible) expect(report.ok).toBe(false);
        expect(flagged).toBe(!exitPossible && inApp.length > 0);
        if (!report.ok) return;
        for (const group of subsets(keys)) {
          const weight = group.reduce((t, s) => t + s.weight, 0);
          const persons = new Set(group.map((s) => s.personId));
          if (weight >= low) {
            expect(persons.size).toBeGreaterThanOrEqual(2);
            expect(group.some((s) => s.device !== 'in_app')).toBe(true);
          }
          if (weight >= high) expect(group.some((s) => s.role !== 'approver')).toBe(true);
        }
        const total = keys.reduce((t, s) => t + s.weight, 0);
        for (const lost of keys) expect(total - lost.weight).toBeGreaterThanOrEqual(high);
        expect(exitPossible).toBe(true);
      }),
      { numRuns: 3000 },
    );
  });

  it('C11 on imported vaults, master keys, non-ed25519 signers and our own keys: flagged exactly when no group outside our software reaches high', () => {
    const kindArb = fc.constantFrom<SignerKind>('ed25519', 'ed25519', 'hash_x', 'preauth_tx');
    const richArb = fc.record({
      signers: fc.array(
        fc.record({
          weight: fc.integer({ min: 0, max: 6 }),
          role: roleArb,
          device: fc.constantFrom<DeviceClass>('ledger', 'hardware_other', 'external_wallet', 'in_app', 'stellaros_service'),
          kind: kindArb,
          originated: fc.boolean(),
          ours: fc.boolean(),
        }),
        { minLength: 1, maxLength: 8 },
      ),
      master: fc.record({ weight: fc.integer({ min: 0, max: 4 }), device: fc.constantFrom<DeviceClass | undefined>(undefined, 'ledger', 'in_app') }),
      createdByStellarOS: fc.boolean(),
      t: fc.array(fc.integer({ min: 1, max: 24 }), { minLength: 3, maxLength: 3 }),
    });
    fc.assert(
      fc.property(richArb, ({ signers, master, createdByStellarOS, t }) => {
        const [low, medium, high] = [...t].sort((x, y) => x - y) as [number, number, number];
        const cfg: SignerConfig = {
          master: { key: K(0), weight: master.weight, ...(master.device ? { device: master.device } : {}) },
          createdByStellarOS,
          thresholds: { low, medium, high },
          signers: signers.map((s, i) => ({
            key: K(i + 1),
            weight: s.weight,
            role: s.role,
            device: s.device,
            kind: s.kind,
            personId: `p${i}`,
            ...(s.kind !== 'ed25519' ? { originatedInStellarOS: s.originated } : {}),
          })),
        };
        const opts: CheckOptions = {
          ownerApprovedNonEd25519: true,
          stellarOSKeys: new Set(signers.flatMap((s, i) => (s.ours ? [K(i + 1)] : []))),
        };
        // Independent model of the keys: the master key is a signer like any other.
        const all = [
          ...cfg.signers.map((s) => ({ ...s, ours: s.device === 'stellaros_service' || opts.stellarOSKeys!.has(s.key) })),
          { key: K(0), weight: master.weight, device: master.device, kind: 'ed25519' as SignerKind, originatedInStellarOS: undefined, ours: false },
        ].filter((k) => k.weight > 0);
        const inOurSoftware = (k: (typeof all)[number]) => k.device === 'in_app' || (k.kind !== 'ed25519' && k.originatedInStellarOS === true);
        const customer = all.filter((k) => !k.ours);
        const exitPossible = someGroupReaches(customer.filter((k) => !inOurSoftware(k)), high);
        const report = checkSignerConfig(cfg, opts);
        expect(report.findings.some((f) => f.rule === 'C11')).toBe(!exitPossible && customer.some(inOurSoftware));
        if (report.ok) expect(exitPossible).toBe(true);
        // checkSignerChange applies C11 to the resulting configuration only.
        const change = checkSignerChange(workedExample, cfg, opts);
        expect(change.findings.some((f) => f.rule === 'C11')).toBe(report.findings.some((f) => f.rule === 'C11'));
      }),
      { numRuns: 3000 },
    );
  });

  it('compiled plans always pass the checker', () => {
    fc.assert(
      fc.property(fc.integer({ min: 2, max: 8 }), fc.integer({ min: 1, max: 3 }), fc.boolean(), (nApprovers, nHeavy, oneInApp) => {
        const members = [
          ...Array.from({ length: nApprovers }, (_, i) => ({
            key: K(i + 1),
            personId: `a${i}`,
            role: 'approver' as const,
            device: (oneInApp && i === 0 ? 'in_app' : 'external_wallet') as DeviceClass,
          })),
          ...Array.from({ length: nHeavy }, (_, i) => ({ key: K(20 + i), personId: `h${i}`, role: 'admin' as const, device: 'ledger' as const })),
          { key: K(40), personId: 'safe', role: 'cold_backup' as const, device: 'hardware_other' as const },
        ];
        const plan = compileVaultPlan(members, { masterKey: K(0), createdByStellarOS: true });
        expect(checkSignerConfig(plan.config).ok).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  it('compiled plans with an in-app key in any role keep C11: the keys outside our software reach high', () => {
    // Teams with two or more in-app keys never compile (C3: their weight reaches low = 2 × approver
    // weight), so at most one key here is in-app, in any position.
    const otherDevice = fc.constantFrom<DeviceClass>('ledger', 'hardware_other', 'external_wallet');
    fc.assert(
      fc.property(
        fc.array(otherDevice, { minLength: 2, maxLength: 8 }),
        fc.array(fc.record({ role: fc.constantFrom<SignerRole>('owner', 'admin'), device: otherDevice }), { minLength: 1, maxLength: 3 }),
        fc.constantFrom<DeviceClass>('ledger', 'hardware_other'),
        fc.nat(),
        (approverDevices, heavy, backupDevice, pick) => {
          const members = [
            ...approverDevices.map((device, i) => ({ key: K(i + 1), personId: `a${i}`, role: 'approver' as const, device })),
            ...heavy.map((h, i) => ({ key: K(20 + i), personId: `h${i}`, role: h.role, device: h.device })),
            { key: K(40), personId: 'safe', role: 'cold_backup' as const, device: backupDevice },
          ];
          const inApp = pick % (members.length + 1); // members.length = no in-app key
          if (inApp < members.length && members[inApp]!.role !== 'cold_backup') members[inApp]!.device = 'in_app';
          const plan = compileVaultPlan(members, { masterKey: K(0), createdByStellarOS: true });
          const outside = plan.config.signers.filter((s) => s.device !== 'in_app');
          expect(someGroupReaches(outside, plan.config.thresholds.high)).toBe(true);
          expect(plan.report).toEqual({ ok: true, findings: [] });
        },
      ),
      { numRuns: 300 },
    );
  });
});
