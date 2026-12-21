/**
 * Vault setup on the signing page (architecture §7.2, ADR 023): the check that ties the plan shown on
 * the setup screen to the exact bytes that will be signed (invariant 5). Pure, so it is unit-tested
 * without a browser (test/setup-check.test.ts).
 *
 * The server's honest setup transaction (VaultSetupService.build in apps/api/src/vault-setup.ts) is,
 * for the temporary account:
 *   - one setOptions per planned signer, setting only `signer: { ed25519PublicKey, weight }`;
 *   - then one last setOptions setting only masterWeight 0 and the planned low/medium/high thresholds.
 * Nothing else is accepted: no other operation type, no operation on another account, no signer that
 * is not an ordinary account key (pre-authorised transaction, hash or signed-payload signers), no
 * flags, home domain or inflation destination, and exactly the planned signers and weights.
 *
 * The plan's thresholds come from the same server, so matching them proves nothing on its own. The
 * vault's safety rules are therefore also checked here, on this device, for the thresholds and weights
 * the transaction sets (setupRuleProblem): a server that sets both the plan and the transaction so that
 * a safety rule breaks is stopped too. Thresholds and weights lowered but still within the rules pass
 * (for example a signer-change threshold below the compiler's choice), and who holds each key, its
 * role and its device class are still the server's word; the page shows them next to each key code.
 * One device class is known here for certain: the key this page keeps (the in-app key on this device)
 * is an in-app key, so a plan that lists it as anything else is refused.
 *
 * In @stellar/stellar-sdk v17 a decoded setOptions operation always carries the keys clearFlags,
 * setFlags, masterWeight, lowThreshold, medThreshold, highThreshold and homeDomain, set to `undefined`
 * when the transaction leaves them out; `signer`, `inflationDest` and `source` appear only when set.
 * So a field counts as set exactly when its value is not `undefined` (an empty home domain is '' and
 * counts as set).
 */
import { StrKey, type Transaction } from '@stellar/stellar-sdk';
import { deviceInWords, keyCode } from './register-helpers.js';

export interface SetupThresholds {
  low: number;
  medium: number;
  high: number;
}

/** A planned signer as GET /v1/vault-setup gives it. Role, device class and person are the server's word. */
export interface SetupPlanSigner {
  key: string;
  weight: number;
  displayName?: string;
  /** owner, admin, approver or cold_backup. */
  role?: string;
  /** The device class the safety rules count (a declared key is a wallet key while the pilot switch is off). */
  device?: string;
  /** The person who registered the key; several keys of one person count together. */
  personId?: string;
}

/** The parts of the setup plan (GET /v1/vault-setup) the transaction must match. */
export interface SetupPlan {
  thresholds: SetupThresholds;
  signers: SetupPlanSigner[];
}

/** What a setup transaction does, read from its decoded operations. */
export interface SetupTransaction {
  /** In the transaction's order. */
  signers: { key: string; weight: number }[];
  masterWeight: number;
  thresholds: SetupThresholds;
}

const SIGNER_OP = new Set(['type', 'source', 'signer']);
const RULES_OP = new Set(['type', 'source', 'masterWeight', 'lowThreshold', 'medThreshold', 'highThreshold']);
const RULES_FIELDS = ['masterWeight', 'lowThreshold', 'medThreshold', 'highThreshold'] as const;
const isWeight = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 255;
const setFields = (o: Record<string, unknown>) => Object.keys(o).filter((k) => o[k] !== undefined);
const IN_WORDS = new Map([
  ['homeDomain', 'a home domain'],
  ['setFlags', 'account flags'],
  ['clearFlags', 'account flags'],
  ['inflationDest', 'an inflation destination'],
  ['masterWeight', "the temporary key's weight"],
  ['lowThreshold', 'a threshold'],
  ['medThreshold', 'a threshold'],
  ['highThreshold', 'a threshold'],
]);
/** Operation fields in plain words, each once (an unknown field by its name). */
const inWords = (fields: string[]) => [...new Set(fields.map((f) => IN_WORDS.get(f) ?? f))].join(' and ');
/** A key as people compare it: its key code. */
const coded = (key: string) => `key code ${keyCode(key) ?? key}`;

/**
 * Read a setup transaction for `source` (the temporary account), refusing anything that is not
 * signer additions followed by one last operation that sets the master weight and thresholds.
 */
export function readSetupTransaction(tx: Transaction, source: string): { ok: true; setup: SetupTransaction } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (tx.source !== source) return no('it is for a different account');
  const ops = (tx as { operations?: unknown }).operations;
  if (!Array.isArray(ops) || ops.length < 2) return no('it does not have the expected operations');
  const signers: { key: string; weight: number }[] = [];
  let rules: SetupTransaction | null = null;
  for (const [i, raw] of ops.entries()) {
    const n = i + 1;
    const op = raw as Record<string, unknown>;
    if (op.type !== 'setOptions') return no(`operation ${n} is a ${String(op.type)} operation, not a signer or rules setting`);
    if (op.source !== undefined && op.source !== source) return no(`operation ${n} acts on another account`);
    const fields = setFields(op);
    if (op.signer !== undefined) {
      const extra = fields.filter((f) => !SIGNER_OP.has(f));
      if (extra.length) return no(`operation ${n} also sets ${inWords(extra)}`);
      const signer = op.signer as Record<string, unknown>;
      const kinds = setFields(signer);
      if (kinds.length !== 2 || !kinds.includes('ed25519PublicKey') || !kinds.includes('weight') || typeof signer.ed25519PublicKey !== 'string' || !StrKey.isValidEd25519PublicKey(signer.ed25519PublicKey))
        return no(`operation ${n} adds a signer that is not an ordinary account key`);
      if (!isWeight(signer.weight)) return no(`operation ${n} sets a signer weight that is not a whole number from 0 to 255`);
      if (rules) return no('a signer is added after the rules are set');
      signers.push({ key: signer.ed25519PublicKey, weight: signer.weight });
      continue;
    }
    const extra = fields.filter((f) => !RULES_OP.has(f));
    if (extra.length) return no(`operation ${n} sets ${inWords(extra)}`);
    if (rules) return no('more than one operation sets the rules');
    if (RULES_FIELDS.some((f) => !isWeight(op[f]))) return no(`operation ${n} does not set every threshold and the temporary key's weight`);
    rules = {
      signers,
      masterWeight: op.masterWeight as number,
      thresholds: { low: op.lowThreshold as number, medium: op.medThreshold as number, high: op.highThreshold as number },
    };
  }
  if (!rules) return no('no operation sets the thresholds and the temporary key\'s weight');
  return { ok: true, setup: rules };
}

/** The network's limit on signers added to an account. */
const MAX_SIGNERS = 20;
const ROLES = new Set(['owner', 'admin', 'approver', 'cold_backup']);
const DEVICES = new Set(['ledger', 'hardware_other', 'external_wallet', 'in_app']);
const HARDWARE = new Set(['ledger', 'hardware_other']);
const total = (xs: { weight: number }[]) => xs.reduce((t, x) => t + x.weight, 0);

/**
 * Why a vault with these thresholds and signers would break one of its safety rules, or null when it
 * keeps them all. The same rules as the policy checker (checkSignerConfig in @stellaros/policy, rules
 * C0–C5, C8, C9 and C11, for a new vault whose temporary key ends with weight 0); that package is not
 * bundled into the signing page, and test/setup-check.test.ts checks that both agree on random setups.
 * Roles, device classes and who holds each key are the plan's (the server's word); a role or device
 * class this page does not know is refused.
 */
export function setupRuleProblem(t: SetupThresholds, signers: SetupPlanSigner[]): string | null {
  const name = (s: SetupPlanSigner) => (s.displayName ? `${s.displayName}'s key (${coded(s.key)})` : `the key with ${coded(s.key)}`);
  if (![t.low, t.medium, t.high].every((x) => isWeight(x) && x >= 1) || !(t.low <= t.medium && t.medium <= t.high))
    return `thresholds low ${t.low}, medium ${t.medium}, high ${t.high} are not valid (each must be 1 to 255, with low ≤ medium ≤ high)`;
  if (signers.length > MAX_SIGNERS) return `it has ${signers.length} signers, more than the network allows (${MAX_SIGNERS})`;
  for (const s of signers) {
    if (!s.role || !ROLES.has(s.role)) return `${name(s)} has no known role`;
    if (!s.device || !DEVICES.has(s.device)) return `${name(s)} has no known device type`;
  }
  const keys = signers.filter((s) => s.weight > 0);
  const all = total(keys);
  const heaviest = Math.max(0, ...keys.map((s) => s.weight));
  if (all < t.high) return `all keys together have weight ${all}, below the signer-change threshold ${t.high}: signer changes would be impossible`;
  if (all - heaviest < t.high)
    return `losing the heaviest key (weight ${heaviest}) would leave weight ${all - heaviest}, below the signer-change threshold ${t.high}: one lost device would lock signer changes`;
  const byPerson = new Map<string, SetupPlanSigner[]>();
  for (const s of keys) {
    const person = s.personId || s.key;
    byPerson.set(person, [...(byPerson.get(person) ?? []), s]);
  }
  for (const held of byPerson.values()) {
    const w = total(held);
    if (w >= t.low) {
      const who = held.length === 1 ? name(held[0]!) : `one person's keys (${held.map(name).join(', ')})`;
      return `${who} ${held.length === 1 ? 'has' : 'have'} weight ${w}, reaching the low threshold ${t.low}: one person could act alone`;
    }
  }
  const inApp = total(keys.filter((s) => s.device === 'in_app'));
  if (inApp >= t.low) return `the in-app keys together have weight ${inApp}, reaching the low threshold ${t.low}: keys kept in this signing page could act without an independent device`;
  const approvers = total(keys.filter((s) => s.role === 'approver'));
  if (approvers >= t.high) return `the approvers together have weight ${approvers}, reaching the signer-change threshold ${t.high}: approvers alone could change signers`;
  if (!keys.some((s) => s.role === 'cold_backup' && HARDWARE.has(s.device!))) return 'it has no cold-backup key of a hardware type';
  if (inApp > 0 && all - inApp < t.high)
    return `without the in-app keys the others have weight ${all - inApp}, below the signer-change threshold ${t.high}: if this signing page became unavailable, signer changes would be impossible`;
  return null;
}

/**
 * Why the plan itself cannot be set up as it stands, or null: its signers must be valid and its rules
 * kept (setupRuleProblem). `localInAppKey` is the public key of the in-app key this signing page keeps,
 * if any: it is an in-app key for certain (honest servers always record it as one), so a plan that
 * lists it with another device type is refused.
 */
export function planProblem(plan: SetupPlan, localInAppKey?: string): string | null {
  const planned = new Set<string>();
  for (const s of plan.signers) {
    if (!StrKey.isValidEd25519PublicKey(s.key) || !isWeight(s.weight) || s.weight === 0) return 'the plan itself lists a signer that is not valid';
    if (planned.has(s.key)) return `the plan itself lists the same key twice (${coded(s.key)})`;
    planned.add(s.key);
  }
  if (!planned.size) return 'the plan itself lists no signer';
  const own = localInAppKey ? plan.signers.find((s) => s.key === localInAppKey) : undefined;
  if (own?.device && own.device !== 'in_app')
    return `the plan lists the key on this device (${coded(own.key)}) as ${deviceInWords(own.device, false)}, but it is an in-app key`;
  const rule = setupRuleProblem(plan.thresholds, plan.signers);
  return rule ? `the plan itself breaks a safety rule: ${rule}` : null;
}

/**
 * The signing rules of the plan in plain words, worked out on this device from the plan's thresholds,
 * weights and roles (not the server's own description). Every sentence holds when planProblem(plan)
 * is null; the signing page shows them only then.
 */
export function planRulesInWords(plan: SetupPlan): string[] {
  const { low, medium, high } = plan.thresholds;
  const approvers = total(plan.signers.filter((s) => s.role === 'approver'));
  return [
    `Payments need signers with total weight ${medium}; no single person can pay alone.`,
    `Signer changes need total weight ${high}, more than all approvers together (${approvers}).`,
    'Losing any single key still leaves signer changes possible.',
    'In-app keys can never pay on their own, and the other keys can change signers without them.',
    'There is a cold-backup key listed as hardware (see its type below).',
    `Thresholds: low ${low}, medium ${medium}, high ${high}. All keys together: weight ${total(plan.signers)}.`,
  ];
}

/**
 * Why the setup transaction does not do exactly what the plan on screen says, or null when it does:
 * a valid plan that keeps the safety rules (planProblem, with this page's in-app key), the same signers with the same weights (no
 * key twice, none missing, none extra), master weight 0, the planned thresholds, and nothing else
 * (readSetupTransaction). Because the transaction must set exactly the plan's thresholds and weights,
 * the safety rules checked for the plan hold for what the transaction sets.
 */
export function setupPlanMismatch(tx: Transaction, plan: SetupPlan, source: string, localInAppKey?: string): string | null {
  const problem = planProblem(plan, localInAppKey);
  if (problem) return problem;
  const planned = new Map(plan.signers.map((s) => [s.key, s]));
  const read = readSetupTransaction(tx, source);
  if (!read.ok) return read.reason;
  const { setup } = read;
  if (setup.masterWeight !== 0) return `the temporary key keeps weight ${setup.masterWeight} (it must become 0)`;
  const t = setup.thresholds;
  const p = plan.thresholds;
  if (t.low !== p.low || t.medium !== p.medium || t.high !== p.high)
    return `thresholds low ${t.low}, medium ${t.medium}, high ${t.high} instead of the planned ${p.low}, ${p.medium}, ${p.high}`;
  const added = new Map<string, number>();
  for (const s of setup.signers) {
    if (added.has(s.key)) return `it adds the same key twice (${coded(s.key)})`;
    added.set(s.key, s.weight);
  }
  for (const key of added.keys()) if (!planned.has(key)) return `it adds a key that is not in the plan (${coded(key)})`;
  for (const [key, s] of planned) {
    const who = s.displayName ? `${s.displayName}'s key (${coded(key)})` : `the key with ${coded(key)}`;
    const weight = added.get(key);
    if (weight === undefined) return `${who} is missing`;
    if (weight !== s.weight) return `${who} gets weight ${weight}, not the planned ${s.weight}`;
  }
  return null;
}
