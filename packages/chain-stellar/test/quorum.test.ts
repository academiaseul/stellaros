import { describe, expect, it } from 'vitest';
import { Account, Keypair, Networks, Operation, TransactionBuilder, type FeeBumpTransaction, type Transaction } from '@stellar/stellar-sdk';
import { ChainError, QuorumChainAccess, type AccountState, type ChainAccess, type SubmitOutcome } from '../src/index.js';

const source = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
const tx = new TransactionBuilder(new Account(source.publicKey(), '100'), { fee: '100', networkPassphrase: Networks.TESTNET })
  .addOperation(Operation.bumpSequence({ bumpTo: '200' }))
  .setTimeout(0)
  .build();
const hash = Buffer.from(tx.hash()).toString('hex');

/** A provider whose submit answers `answer`, or throws it if it is an Error. */
const provider = (answer: SubmitOutcome | Error): ChainAccess => ({
  network: 'testnet',
  getAccount: async (): Promise<AccountState | null> => null,
  getOutcome: async (h) => ({ status: 'pending', hash: h }),
  submit: async (_t: Transaction | FeeBumpTransaction) => {
    if (answer instanceof Error) throw answer;
    return answer;
  },
});
const lost = () => new Error('socket hang up');
const refused = (code: string): SubmitOutcome => ({ status: 'rejected', hash, code });

describe('QuorumChainAccess.submit', () => {
  it('a provider that took the transaction wins over refusals and failures', async () => {
    const q = new QuorumChainAccess([provider(lost()), provider(refused('txBadSeq')), provider({ status: 'pending', hash })]);
    expect(await q.submit(tx)).toEqual({ status: 'pending', hash });
  });

  it('a refusal while another provider failed is not final: the outcome is unknown', async () => {
    // The failed provider may have relayed the transaction before its answer was lost; the other
    // one then refuses it (txBadSeq once ours applied, or a fee or queue refusal of its own).
    for (const code of ['txBadSeq', 'txInsufficientFee']) {
      const q = new QuorumChainAccess([provider(lost()), provider(refused(code))]);
      await expect(q.submit(tx)).rejects.toSatisfy((e: unknown) => e instanceof ChainError && e.code === 'PROVIDER_UNAVAILABLE');
    }
  });

  it('a refusal from every provider is returned as it is', async () => {
    const q = new QuorumChainAccess([provider(refused('txInsufficientFee')), provider(refused('txInsufficientFee'))]);
    expect(await q.submit(tx)).toEqual(refused('txInsufficientFee'));
  });

  it('no answer at all is unknown too', async () => {
    const q = new QuorumChainAccess([provider(lost()), provider(lost())]);
    await expect(q.submit(tx)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });
});
