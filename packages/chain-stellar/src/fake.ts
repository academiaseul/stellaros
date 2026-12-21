/**
 * Deterministic in-memory ChainAccess for tests. It enforces the protocol rules the kernel relies
 * on, so tests fail the way the network would:
 *   - network passphrase must match;
 *   - sequence: valid iff (minSeqNum ?? seq) ≤ account.seq < tx.seq, with plain tx requiring seq = account.seq + 1;
 *   - every signature must verify and be used; the tx source must meet LOW, each op's source its level;
 *   - extra signatures → txBadAuthExtra; insufficient op auth → txFailed[op_bad_auth] (fee/seq consumed).
 * It applies only payments of XLM and SetOptions signer/threshold changes, which is enough for kernel tests.
 */
import { FeeBumpTransaction, Keypair, type Transaction } from '@stellar/stellar-sdk';
import { parseUnits } from '@stellaros/money';
import { PASSPHRASE, type AccountState, type ChainAccess, type NetworkName, type SubmitOutcome } from './index.js';

type Level = 'low' | 'medium' | 'high';

export class FakeChainAccess implements ChainAccess {
  readonly accounts = new Map<string, AccountState>();
  readonly outcomes = new Map<string, SubmitOutcome>();
  ledger = 1000;
  constructor(readonly network: NetworkName = 'testnet') {}

  addAccount(a: Omit<AccountState, 'ledger'>): void {
    this.accounts.set(a.address, { ...a, ledger: this.ledger });
  }

  async getAccount(address: string): Promise<AccountState | null> {
    const a = this.accounts.get(address);
    return a ? structuredClone(a) : null;
  }

  async submit(env: Transaction | FeeBumpTransaction): Promise<SubmitOutcome> {
    if (env.networkPassphrase !== PASSPHRASE[this.network]) return { status: 'rejected', hash: '', code: 'txBadNetwork' };
    const tx = env instanceof FeeBumpTransaction ? env.innerTransaction : env;
    const hash = Buffer.from(env.hash()).toString('hex');
    const source = this.accounts.get(tx.source);
    if (!source) return this.finish(hash, { status: 'rejected', hash, code: 'txNoAccount' });

    const seq = BigInt(tx.sequence);
    const minSeq = tx.minAccountSequence !== undefined ? BigInt(tx.minAccountSequence) : undefined;
    const seqOk = minSeq !== undefined ? minSeq <= source.sequence && source.sequence < seq : seq === source.sequence + 1n;
    if (!seqOk) return this.finish(hash, { status: 'rejected', hash, code: 'txBadSeq' });

    // Verify signatures.
    const txHash = Buffer.from(tx.hash());
    const sigs = (tx.signatures as unknown as { hint: { value: Uint8Array }; signature: { value: Uint8Array } }[]).map((s) => ({
      hint: Buffer.from(s.hint.value),
      sig: Buffer.from(s.signature.value),
    }));
    const used = new Set<number>();
    const weightFor = (acct: AccountState, level: Level): boolean => {
      const keys = [...acct.signers.filter((s) => s.kind === 'ed25519'), { key: acct.address, weight: acct.masterWeight, kind: 'ed25519' as const }];
      // Like stellar-core: consume matching signatures only until the needed weight is reached.
      const needed = Math.max(acct.thresholds[level], 1);
      let w = 0;
      for (const k of keys) {
        if (w >= needed) break;
        if (k.weight === 0) continue;
        const kp = Keypair.fromPublicKey(k.key);
        const i = sigs.findIndex((s) => s.hint.equals(Buffer.from(kp.signatureHint())) && kp.verify(txHash, s.sig));
        if (i >= 0) {
          w += k.weight;
          used.add(i);
        }
      }
      return w >= needed;
    };
    if (!weightFor(source, 'low')) return this.finish(hash, { status: 'rejected', hash, code: 'txBadAuth' });

    const opResults: boolean[] = tx.operations.map((op) => {
      const acct = this.accounts.get(op.source ?? tx.source);
      if (!acct) return false;
      const level: Level =
        op.type === 'setOptions' && (op.signer || op.masterWeight !== undefined || op.lowThreshold !== undefined || op.medThreshold !== undefined || op.highThreshold !== undefined)
          ? 'high'
          : op.type === 'accountMerge'
            ? 'high'
            : op.type === 'bumpSequence'
              ? 'low'
              : 'medium';
      return weightFor(acct, level);
    });
    if (used.size !== sigs.length) return this.finish(hash, { status: 'rejected', hash, code: 'txBadAuthExtra' });

    // Fee and sequence are consumed from here on.
    source.sequence = seq;
    source.balanceStroops -= BigInt(tx.fee);
    this.ledger++;
    if (opResults.some((ok) => !ok)) return this.finish(hash, { status: 'failed', hash, code: 'txFailed[op_bad_auth]' });

    for (const op of tx.operations) {
      const acct = this.accounts.get(op.source ?? tx.source)!;
      if (op.type === 'payment' && op.asset.isNative()) {
        const dest = this.accounts.get(op.destination);
        const amount = parseUnits(op.amount);
        acct.balanceStroops -= amount;
        if (dest) dest.balanceStroops += amount;
      }
      if (op.type === 'setOptions') {
        if (op.signer && 'ed25519PublicKey' in op.signer) {
          const key = op.signer.ed25519PublicKey as string;
          acct.signers = acct.signers.filter((s) => s.key !== key);
          if (Number(op.signer.weight) > 0) acct.signers.push({ key, weight: Number(op.signer.weight), kind: 'ed25519' });
        }
        if (op.masterWeight !== undefined) acct.masterWeight = op.masterWeight;
        if (op.lowThreshold !== undefined) acct.thresholds.low = op.lowThreshold;
        if (op.medThreshold !== undefined) acct.thresholds.medium = op.medThreshold;
        if (op.highThreshold !== undefined) acct.thresholds.high = op.highThreshold;
      }
    }
    for (const a of this.accounts.values()) a.ledger = this.ledger;
    return this.finish(hash, { status: 'success', hash, ledger: this.ledger });
  }

  async getOutcome(hash: string): Promise<SubmitOutcome> {
    return this.outcomes.get(hash) ?? { status: 'pending', hash };
  }

  private finish(hash: string, outcome: SubmitOutcome): SubmitOutcome {
    if (hash) this.outcomes.set(hash, outcome);
    // Mirror the RPC flow: a successful send is "pending" until polled.
    return outcome.status === 'success' || outcome.status === 'failed' ? { status: 'pending', hash } : outcome;
  }
}
