/**
 * Signature verification and assembly (architecture §8.3).
 *
 * Stellar rejects a transaction that carries a signature not needed by any account it authorises
 * (txBAD_AUTH_EXTRA) [P]. So we:
 *   1. verify every collected signature (ed25519 over the network-bound transaction hash) and
 *      discard anything that is not a current signer;
 *   2. for each account that must authorise, pick the fewest signatures whose weight meets the
 *      required threshold (heaviest first);
 *   3. attach exactly the union of those picks.
 * A signature from one key counts for every account where that key is a signer.
 */
import { Keypair, StrKey, type FeeBumpTransaction, type Transaction } from '@stellar/stellar-sdk';

export type Level = 'low' | 'medium' | 'high';

export interface AccountRequirement {
  account: string;
  required: Level;
  thresholds: Record<Level, number>;
  /** Current signers including the master key with its weight (from a cross-checked chain read). */
  signers: { key: string; weight: number }[];
}

export interface CollectedSignature {
  /** Public key (G…) the approver claims to have signed with. */
  publicKey: string;
  /** Raw 64-byte ed25519 signature, base64. */
  signature: string;
}

export interface AssemblyResult {
  ok: boolean;
  /** Keys whose signatures are attached, in attach order. */
  attached: string[];
  /** Verified signatures not needed (kept, never attached). */
  unused: string[];
  /** Signatures that failed verification or are not current signers. */
  rejected: { publicKey: string; reason: 'not_a_signer' | 'bad_signature' | 'invalid_key' | 'duplicate' }[];
  /** Per account: weight present from verified signatures vs needed. */
  coverage: { account: string; needed: number; present: number; met: boolean }[];
}

export function verifySignatures(tx: Transaction | FeeBumpTransaction, sigs: CollectedSignature[], requirements: AccountRequirement[]) {
  const hash = Buffer.from(tx.hash());
  const signerKeys = new Set(requirements.flatMap((r) => r.signers.filter((s) => s.weight > 0).map((s) => s.key)));
  const verified = new Map<string, Buffer>();
  const rejected: AssemblyResult['rejected'] = [];
  for (const s of sigs) {
    if (!StrKey.isValidEd25519PublicKey(s.publicKey)) {
      rejected.push({ publicKey: s.publicKey, reason: 'invalid_key' });
      continue;
    }
    if (verified.has(s.publicKey)) {
      rejected.push({ publicKey: s.publicKey, reason: 'duplicate' });
      continue;
    }
    const sig = Buffer.from(s.signature, 'base64');
    if (sig.length !== 64 || !Keypair.fromPublicKey(s.publicKey).verify(hash, sig)) {
      rejected.push({ publicKey: s.publicKey, reason: 'bad_signature' });
      continue;
    }
    if (!signerKeys.has(s.publicKey)) {
      rejected.push({ publicKey: s.publicKey, reason: 'not_a_signer' });
      continue;
    }
    verified.set(s.publicKey, sig);
  }
  return { verified, rejected };
}

/** Choose signatures and attach them to `tx` (mutates tx.signatures only when ok). */
export function assemble(tx: Transaction | FeeBumpTransaction, sigs: CollectedSignature[], requirements: AccountRequirement[]): AssemblyResult {
  const { verified, rejected } = verifySignatures(tx, sigs, requirements);
  const chosen = new Set<string>();
  const coverage: AssemblyResult['coverage'] = [];

  for (const req of requirements) {
    const needed = req.thresholds[req.required];
    const available = req.signers
      .filter((s) => s.weight > 0 && verified.has(s.key))
      .sort((a, b) => b.weight - a.weight || (a.key < b.key ? -1 : 1));
    // Keys already chosen for another account count here too, at no extra cost.
    let present = available.filter((s) => chosen.has(s.key)).reduce((t, s) => t + s.weight, 0);
    for (const s of available) {
      if (present >= needed) break;
      if (chosen.has(s.key)) continue;
      chosen.add(s.key);
      present += s.weight;
    }
    // Threshold 0 still needs one signature from the account (Stellar treats it as "any signer").
    const met = present >= Math.max(needed, 1);
    coverage.push({ account: req.account, needed, present, met });
  }

  const ok = coverage.every((c) => c.met);
  const attached = [...chosen];
  if (ok) {
    if (tx.signatures.length > 0) throw new Error('assemble() expects an unsigned envelope; signatures are only ever attached here');
    // addSignature re-verifies against the transaction hash before attaching.
    for (const key of attached) tx.addSignature(key, verified.get(key)!.toString('base64'));
  }
  return { ok, attached: ok ? attached : [], unused: [...verified.keys()].filter((k) => !chosen.has(k)), rejected, coverage };
}
