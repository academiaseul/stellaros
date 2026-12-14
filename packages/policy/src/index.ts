/**
 * Policy compiler + signer-setup checker for classic multisig vaults.
 *
 * Stellar facts this relies on [P]:
 * - An account has a master key (weight 0–255) plus up to 20 additional signers, weights 0–255.
 * - Thresholds low/medium/high are 0–255. Payments need medium; signer/threshold/master-weight
 *   changes (SetOptions) and AccountMerge need high; BumpSequence and ClaimClaimableBalance need low.
 * - A signer's weight counts toward every threshold.
 *
 * The checker is a pure function. Every rule is labelled with its ID so the UI, audit log and
 * tests speak the same language.
 */

export type Threshold = 'low' | 'medium' | 'high';
export type Thresholds = Record<Threshold, number>;

/** Where the private key lives. `in_app` keys run inside StellarOS software; `stellaros_service` keys are ours. */
export type DeviceClass = 'ledger' | 'hardware_other' | 'external_wallet' | 'in_app' | 'stellaros_service';
export type SignerRole = 'owner' | 'admin' | 'approver' | 'cold_backup';
export type SignerKind = 'ed25519' | 'preauth_tx' | 'hash_x' | 'signed_payload';

export interface PlannedSigner {
  key: string;
  weight: number;
  role: SignerRole;
  device: DeviceClass;
  kind: SignerKind;
  /** The human who controls the key. Several keys may belong to one person. */
  personId: string;
  /** For non-ed25519 signers: whether the secret / pre-authorised tx was produced by StellarOS software. */
  originatedInStellarOS?: boolean;
}

export interface SignerConfig {
  /** The account's own key ("master"). Counted as a signer with `masterWeight`. */
  master: { key: string; weight: number; personId?: string; device?: DeviceClass };
  signers: PlannedSigner[];
  thresholds: Thresholds;
  /** True for vaults StellarOS creates (master weight must be 0); false for imported vaults. */
  createdByStellarOS: boolean;
}

export interface CheckOptions {
  /** Keys StellarOS holds (fee payer, TTL keeper, client_domain). Never allowed as signers. */
  stellarOSKeys?: ReadonlySet<string>;
  /** An Owner approved non-ed25519 signers after step-up (rule C7). */
  ownerApprovedNonEd25519?: boolean;
}

export type RuleId = 'C0' | 'C1' | 'C2' | 'C3' | 'C4' | 'C5' | 'C6' | 'C7' | 'C8' | 'C9' | 'C10' | 'C11';

export interface Finding {
  rule: RuleId;
  severity: 'violation' | 'warning';
  message: string;
}

export interface CheckReport {
  ok: boolean;
  findings: Finding[];
}

const MAX_EXTRA_SIGNERS = 20;
const HARDWARE: ReadonlySet<DeviceClass> = new Set(['ledger', 'hardware_other']);

interface EffectiveKey {
  key: string;
  weight: number;
  role: SignerRole | 'master';
  device: DeviceClass | 'unknown';
  kind: SignerKind;
  personId: string;
  stellarOSSoftware: boolean;
}

function effectiveKeys(cfg: SignerConfig): EffectiveKey[] {
  const keys: EffectiveKey[] = cfg.signers
    .filter((s) => s.weight > 0)
    .map((s) => ({
      key: s.key,
      weight: s.weight,
      role: s.role,
      device: s.device,
      kind: s.kind,
      personId: s.personId,
      stellarOSSoftware:
        s.device === 'in_app' ||
        s.device === 'stellaros_service' ||
        (s.kind !== 'ed25519' && s.originatedInStellarOS === true),
    }));
  if (cfg.master.weight > 0) {
    keys.push({
      key: cfg.master.key,
      weight: cfg.master.weight,
      role: 'master',
      device: cfg.master.device ?? 'unknown',
      kind: 'ed25519',
      personId: cfg.master.personId ?? `master:${cfg.master.key}`,
      stellarOSSoftware: cfg.master.device === 'in_app' || cfg.master.device === 'stellaros_service',
    });
  }
  return keys;
}

const sum = (xs: Iterable<number>): number => {
  let t = 0;
  for (const x of xs) t += x;
  return t;
};

const isByte = (n: number): boolean => Number.isInteger(n) && n >= 0 && n <= 255;

/** Check a signer configuration against rules C0–C9 and C11 (C10 compares two configurations: see checkSignerChange). */
export function checkSignerConfig(cfg: SignerConfig, opts: CheckOptions = {}): CheckReport {
  const findings: Finding[] = [];
  const v = (rule: RuleId, message: string) => findings.push({ rule, severity: 'violation', message });
  const w = (rule: RuleId, message: string) => findings.push({ rule, severity: 'warning', message });
  const { low, medium, high } = cfg.thresholds;

  // C0 — well-formed values. We require thresholds ≥ 1 so "no signature needed" can never happen,
  // and low ≤ medium ≤ high (the co-signer profile, which breaks this ordering, is a separate checker).
  for (const [name, t] of Object.entries(cfg.thresholds)) {
    if (!isByte(t) || t < 1) v('C0', `${name} threshold must be an integer in [1, 255], got ${t}`);
  }
  if (!(low <= medium && medium <= high)) v('C0', `thresholds must satisfy low ≤ medium ≤ high (got ${low}/${medium}/${high})`);
  if (!isByte(cfg.master.weight)) v('C0', `master weight must be an integer in [0, 255]`);
  const seen = new Set<string>();
  for (const s of cfg.signers) {
    if (!isByte(s.weight)) v('C0', `signer ${short(s.key)} weight must be an integer in [0, 255]`);
    if (seen.has(s.key) || s.key === cfg.master.key) v('C0', `signer ${short(s.key)} appears more than once`);
    seen.add(s.key);
  }

  const keys = effectiveKeys(cfg);
  const customer = keys.filter((k) => k.device !== 'stellaros_service' && !opts.stellarOSKeys?.has(k.key));
  const total = sum(customer.map((k) => k.weight));

  // C1 — high stays reachable by customer keys after losing any one key (and with all keys).
  const heaviest = Math.max(0, ...customer.map((k) => k.weight));
  if (total < high) v('C1', `customer keys total ${total}, below high threshold ${high}: signer changes impossible`);
  else if (total - heaviest < high)
    v('C1', `losing the heaviest key (weight ${heaviest}) leaves ${total - heaviest} < high ${high}: one lost device locks signer changes`);

  // C2 — no single person reaches low (every payment, sequence bump or claim needs two people).
  const byPerson = new Map<string, number>();
  for (const k of keys) byPerson.set(k.personId, (byPerson.get(k.personId) ?? 0) + k.weight);
  for (const [person, weight] of byPerson) {
    if (weight >= low) v('C2', `one person (${person}) holds weight ${weight} ≥ low ${low}: can act alone`);
  }

  // C3 — StellarOS-software weight stays below low (hence below medium and high).
  const sosWeight = sum(keys.filter((k) => k.stellarOSSoftware).map((k) => k.weight));
  if (sosWeight >= low)
    v('C3', `keys inside the vault software total ${sosWeight} ≥ low ${low}: a compromise of our software could act without an independent device`);

  // C4 — approvers together cannot reach high (cannot rewrite the signer set).
  const approverWeight = sum(keys.filter((k) => k.role === 'approver').map((k) => k.weight));
  if (approverWeight >= high) v('C4', `approvers total ${approverWeight} ≥ high ${high}: approvers alone could change signers`);

  // C5 — a hardware cold backup exists.
  if (!cfg.signers.some((s) => s.role === 'cold_backup' && s.weight > 0 && HARDWARE.has(s.device)))
    v('C5', 'no hardware cold-backup signer with weight > 0');

  // C6 — master key.
  if (cfg.master.weight > 0) {
    if (cfg.createdByStellarOS) v('C6', 'vaults created by the vault software must set master weight to 0');
    else w('C6', 'master key still has weight; setting it to 0 is recommended hardening');
  }

  // C7 — only ed25519 signers unless an Owner approved after step-up.
  for (const s of cfg.signers) {
    if (s.kind !== 'ed25519' && s.weight > 0 && !opts.ownerApprovedNonEd25519)
      v('C7', `signer ${short(s.key)} is ${s.kind}; needs Owner approval with step-up`);
  }

  // C8 — StellarOS-held keys never sign for a customer vault.
  for (const k of keys) {
    if (k.device === 'stellaros_service' || opts.stellarOSKeys?.has(k.key))
      v('C8', `signer ${short(k.key)} is a key held by the vault service`);
  }

  // C9 — protocol limit on additional signers.
  if (cfg.signers.length > MAX_EXTRA_SIGNERS)
    v('C9', `${cfg.signers.length} signers exceeds the protocol limit of ${MAX_EXTRA_SIGNERS}`);

  // C11 — exit guarantee: with EVERY key inside StellarOS software lost at once (in-app keys are
  // non-exportable and live on our signing origin, so they fail together), the customer keys outside
  // our software still reach high. high ≥ medium ≥ low (C0), so they can still pay, change signers
  // and merge the account without us. C1 covers losing any ONE key; this covers the correlated loss.
  // A violation for imported vaults too, like the other lockout rule C1 (C6 is the only rule that
  // depends on createdByStellarOS, because an imported vault's master key is the customer's own key).
  // With no software keys this is the same condition as C1's "total < high", reported there.
  const softwareWeight = sum(customer.filter((k) => k.stellarOSSoftware).map((k) => k.weight));
  const outsideWeight = total - softwareWeight;
  if (softwareWeight > 0 && outsideWeight < high)
    v('C11', `keys outside the vault software total ${outsideWeight}, below high threshold ${high}: if our signing page became unavailable, signer changes would be impossible`);

  return { ok: !findings.some((f) => f.severity === 'violation'), findings };
}

/**
 * C10 — a signer change is only safe if the *current* signers can authorise it (current high)
 * and the *resulting* configuration passes the checker (C0–C9 and C11 on `next`).
 * C11 is deliberately not applied to `current`: a change that repairs a C11 failure must stay possible.
 */
export function checkSignerChange(current: SignerConfig, next: SignerConfig, opts: CheckOptions = {}): CheckReport {
  const report = checkSignerConfig(next, opts);
  const findings = [...report.findings];
  const currentCustomerTotal = sum(
    effectiveKeys(current)
      .filter((k) => k.device !== 'stellaros_service' && !opts.stellarOSKeys?.has(k.key))
      .map((k) => k.weight),
  );
  if (currentCustomerTotal < current.thresholds.high) {
    findings.push({
      rule: 'C10',
      severity: 'violation',
      message: `current customer keys total ${currentCustomerTotal} < current high ${current.thresholds.high}: the change cannot be signed`,
    });
  }
  return { ok: !findings.some((f) => f.severity === 'violation'), findings };
}

// ---------------------------------------------------------------------------------------------
// Compiler: from people and roles to weights and thresholds.

export interface SignerPlanMember {
  key: string;
  personId: string;
  role: SignerRole;
  device: DeviceClass;
}

export interface CompiledPlan {
  config: SignerConfig;
  report: CheckReport;
  /** Which signer-change policy the team's shape allowed (strictest available). */
  tier: SignerChangeTier;
  /** Plain-language description of the resulting quorums, for the review screen. */
  summary: string[];
}

/**
 * Compile a vault signer plan with this default policy:
 *   - any two approvers (or an approver plus an owner/admin/backup key) can pay → low = medium
 *   - signer changes need more weight than all approvers together, and stay possible after
 *     losing any one key → high
 * Approvers get weight `a`, owner/admin/backup keys weight `b` with a ≤ b < 2a (so no single key
 * can pay). Searches small values and returns the lowest-weight configuration passing every rule.
 *
 * Constraint discovered while testing: rules C1 (high survives any single loss) and C4 (approvers
 * alone stay below high) together require at least TWO non-approver keys.
 *
 * C11 never removes a plan: C3 (software weight < low = 2a, with every weight ≥ a) leaves at most
 * one in-app key, of weight ≤ b, so C1 (total − b ≥ high) already implies C11 here. Verified once by
 * diffing compiler output with and without C11 over every device mix with at most one in-app key
 * (2–4 approvers, 1–2 owner/admin keys): identical.
 */
export function compileVaultPlan(
  members: SignerPlanMember[],
  opts: CheckOptions & { masterKey: string; createdByStellarOS: boolean },
): CompiledPlan {
  const approvers = members.filter((m) => m.role === 'approver');
  const heavy = members.filter((m) => m.role !== 'approver');
  if (approvers.length < 2) throw new Error('a vault needs at least two approvers (every payment needs two people)');
  if (!members.some((m) => m.role === 'cold_backup')) throw new Error('a vault needs a hardware cold-backup signer');
  if (heavy.length < 2)
    throw new Error('a vault needs at least two owner/admin/backup keys, so signer changes survive one lost key without approvers alone controlling them');

  const n = approvers.length;
  // Signer-change policy tiers, strictest first:
  //   1 "two-of-three": two owner/admin/backup keys plus one more signer can change signers;
  //     all approvers plus one heavy key cannot.
  //   2 "two-heavy":    every signer-change group needs at least two owner/admin/backup keys.
  //   3 "one-heavy":    approvers alone cannot change signers (C4); one heavy key plus approvers can.
  const tiers: { tier: SignerChangeTier; ok: (high: number, a: number, b: number) => boolean }[] = [
    { tier: 'two_of_three', ok: (h, a, b) => h <= 2 * b + a && h > n * a + b },
    { tier: 'two_heavy', ok: (h, a, b) => h > n * a + b },
    { tier: 'one_heavy', ok: () => true },
  ];

  for (const { tier, ok } of tiers) {
    for (let a = 1; a <= 40; a++) {
      for (let b = a; b < 2 * a; b++) {
        const medium = 2 * a;
        const total = n * a + heavy.length * b;
        const maxHigh = Math.min(255, total - b); // C1: survive losing the heaviest key
        for (let high = Math.max(medium, n * a + 1); high <= maxHigh; high++) {
          if (!ok(high, a, b)) continue;
          const config: SignerConfig = {
            master: { key: opts.masterKey, weight: 0 },
            createdByStellarOS: opts.createdByStellarOS,
            thresholds: { low: medium, medium, high },
            signers: [
              ...approvers.map((m) => ({ ...m, weight: a, kind: 'ed25519' as const })),
              ...heavy.map((m) => ({ ...m, weight: b, kind: 'ed25519' as const })),
            ],
          };
          const report = checkSignerConfig(config, opts);
          if (report.ok) return { config, report, tier, summary: describePlan(config, tier) };
        }
      }
    }
  }
  throw new Error('no weight assignment satisfies every rule for this team; add independent devices or a hardware key');
}

export type SignerChangeTier = 'two_of_three' | 'two_heavy' | 'one_heavy';

/** Plain-language quorum description for the review screen. */
export function describePlan(cfg: SignerConfig, tier?: SignerChangeTier): string[] {
  const { medium, high } = cfg.thresholds;
  const approverWeight = sum(cfg.signers.filter((s) => s.role === 'approver').map((s) => s.weight));
  const changeRule =
    tier === 'two_of_three'
      ? 'two of owner, admin and cold backup, plus one more signer'
      : tier === 'two_heavy'
        ? 'at least two owner, admin or backup keys'
        : `more than all approvers together (${approverWeight}), so at least one owner, admin or backup key`;
  return [
    `Payments need total weight ${medium}; no single person can pay alone.`,
    `Signer changes need total weight ${high}: ${changeRule}.`,
    'Losing any single key still leaves signer changes possible.',
    'Keys stored inside the vault software can never reach a payment quorum on their own.',
  ];
}

function short(key: string): string {
  return key.length > 12 ? `${key.slice(0, 4)}…${key.slice(-4)}` : key;
}
