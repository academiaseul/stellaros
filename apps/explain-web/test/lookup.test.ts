import { describe, expect, it } from 'vitest';
import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { explain } from '@stellaros/explainer';
import { asTxHash, crossCheckedTransaction, LookupError, matchHash, recentTransactionHash, recordedWarnings, resultCode, TX_SERVERS } from '../src/lookup.js';
import type { Fetch } from '../src/prices.js';

const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const A = 'https://a.example/';
const B = 'https://b.example/';
const SUCCESS = 'AAAAAAAAAGQAAAAAAAAAAQAAAAAAAAABAAAAAAAAAAA='; // txSuccess, one successful payment
const FAILED = 'AAAAAAAAAGT/////AAAAAQAAAAAAAAAB////+gAAAAA='; // txFailed

function payment(seq: string, net = Networks.TESTNET) {
  const tx = new TransactionBuilder(new Account(kp(1).publicKey(), seq), { fee: '100', networkPassphrase: net })
    .addOperation(Operation.payment({ destination: kp(2).publicKey(), asset: Asset.native(), amount: '10' }))
    .setTimeout(0)
    .build();
  tx.sign(kp(1));
  return { xdr: tx.toXDR(), hash: Buffer.from(tx.hash()).toString('hex'), tx };
}

type Answer = Record<string, unknown> | 'http500' | 'down';
/** A fake RPC: each server answers getTransaction from its own table, keyed by hash. */
function fakeRpc(tables: Record<string, Record<string, Answer>>, extra: Record<string, Record<string, unknown>> = {}): Fetch & { calls: string[] } {
  const calls: string[] = [];
  const f = (async (url: string, init: { body: string }) => {
    const { method, params } = JSON.parse(init.body) as { method: string; params: { hash?: string } };
    calls.push(`${url} ${method}`);
    const answer: Answer | undefined = method === 'getTransaction' ? tables[url]?.[params.hash!] ?? { status: 'NOT_FOUND' } : (extra[url]?.[method] as Answer | undefined);
    if (answer === 'down') throw new TypeError('network error');
    if (answer === 'http500') return { ok: false, status: 500, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result: answer }) };
  }) as unknown as Fetch & { calls: string[] };
  f.calls = calls;
  return f;
}

const found = (envelopeXdr: string, over: Record<string, unknown> = {}) => ({ status: 'SUCCESS', envelopeXdr, resultXdr: SUCCESS, ledger: 6_247_249, createdAt: '1797259900', ...over });
const servers = [A, B] as const;

describe('reading a hash', () => {
  it('accepts 64 hex characters, with or without 0x, in any case', () => {
    const h = 'AB'.repeat(32);
    expect(asTxHash(h)).toBe(h.toLowerCase());
    expect(asTxHash(`  0x${h}\n`)).toBe(h.toLowerCase());
  });
  it('does not mistake XDR, account IDs or short hex for a hash', () => {
    expect(asTxHash(payment('1').xdr)).toBeUndefined();
    expect(asTxHash(kp(1).publicKey())).toBeUndefined();
    expect(asTxHash('ab'.repeat(31))).toBeUndefined();
    expect(asTxHash(`${'ab'.repeat(32)}0`)).toBeUndefined();
  });
  it('uses two different public servers on each network', () => {
    for (const [a, b] of Object.values(TX_SERVERS)) {
      expect(new URL(a).host).not.toBe(new URL(b).host);
      expect(a.startsWith('https://') && b.startsWith('https://')).toBe(true);
    }
  });
});

describe('looking up a transaction on two servers', () => {
  const t = payment('41');

  it('returns the transaction when both servers agree and the bytes have the hash asked for', async () => {
    const f = fakeRpc({ [A]: { [t.hash]: found(t.xdr) }, [B]: { [t.hash]: found(t.xdr) } });
    const r = await crossCheckedTransaction(t.hash, 'testnet', { fetch: f, servers });
    expect(r).toMatchObject({ hash: t.hash, status: 'SUCCESS', resultCode: 'txSuccess', ledger: 6_247_249, closedAt: 1_797_259_900, envelopeXdr: t.xdr, matched: 'transaction' });
    expect(f.calls.sort()).toEqual([`${A} getTransaction`, `${B} getTransaction`]);
  });

  it('reports a failed transaction as failed', async () => {
    const f = fakeRpc({ [A]: { [t.hash]: found(t.xdr, { status: 'FAILED', resultXdr: FAILED }) }, [B]: { [t.hash]: found(t.xdr, { status: 'FAILED', resultXdr: FAILED }) } });
    expect(await crossCheckedTransaction(t.hash, 'testnet', { fetch: f, servers })).toMatchObject({ status: 'FAILED', resultCode: 'txFailed' });
  });

  it('refuses when neither server has it, and says why', async () => {
    const err = await crossCheckedTransaction(t.hash, 'testnet', { fetch: fakeRpc({}), servers }).catch((e) => e);
    expect(err).toBeInstanceOf(LookupError);
    expect(err.message).toMatch(/Neither server has this transaction on testnet.*7 days/);
  });

  it('refuses when only one server has it', async () => {
    const err = await crossCheckedTransaction(t.hash, 'testnet', { fetch: fakeRpc({ [B]: { [t.hash]: found(t.xdr) } }), servers }).catch((e) => e);
    expect(err).toBeInstanceOf(LookupError);
    expect(err.message).toMatch(/Only b\.example has this transaction/);
  });

  it('refuses when the servers return different bytes', async () => {
    const other = payment('42');
    const f = fakeRpc({ [A]: { [t.hash]: found(t.xdr) }, [B]: { [t.hash]: found(other.xdr) } });
    await expect(crossCheckedTransaction(t.hash, 'testnet', { fetch: f, servers })).rejects.toThrow(/different transaction bytes/);
  });

  it('refuses when the servers disagree on the result', async () => {
    const f = fakeRpc({ [A]: { [t.hash]: found(t.xdr) }, [B]: { [t.hash]: found(t.xdr, { status: 'FAILED', resultXdr: FAILED }) } });
    await expect(crossCheckedTransaction(t.hash, 'testnet', { fetch: f, servers })).rejects.toThrow(/disagree on the result/);
  });

  it('refuses when the servers disagree on the ledger', async () => {
    const f = fakeRpc({ [A]: { [t.hash]: found(t.xdr) }, [B]: { [t.hash]: found(t.xdr, { ledger: 6_247_250 }) } });
    await expect(crossCheckedTransaction(t.hash, 'testnet', { fetch: f, servers })).rejects.toThrow(/disagree on when/);
  });

  it('refuses when both servers agree on bytes that do not have the hash asked for', async () => {
    const other = payment('43');
    const f = fakeRpc({ [A]: { [t.hash]: found(other.xdr) }, [B]: { [t.hash]: found(other.xdr) } });
    await expect(crossCheckedTransaction(t.hash, 'testnet', { fetch: f, servers })).rejects.toThrow(/do not have the hash you asked for/);
  });

  it('checks the hash for the chosen network: a testnet transaction does not match on mainnet', async () => {
    const f = fakeRpc({ [A]: { [t.hash]: found(t.xdr) }, [B]: { [t.hash]: found(t.xdr) } });
    await expect(crossCheckedTransaction(t.hash, 'mainnet', { fetch: f, servers })).rejects.toThrow(/do not have the hash you asked for/);
  });

  it('accepts the hash of the transaction inside a fee-bump, and says so', () => {
    const feeBump = TransactionBuilder.buildFeeBumpTransaction(kp(3), '1000', t.tx, Networks.TESTNET);
    feeBump.sign(kp(3));
    expect(matchHash(feeBump.toXDR(), 'testnet', t.hash)).toBe('fee-bump inner');
    expect(matchHash(feeBump.toXDR(), 'testnet', Buffer.from(feeBump.hash()).toString('hex'))).toBe('transaction');
  });

  it('refuses bytes that are not a transaction', () => {
    expect(() => matchHash('AAAA', 'testnet', t.hash)).toThrow(/not a Stellar transaction/);
  });

  it('fails closed when a server is down, errors, or answers half a transaction', async () => {
    await expect(crossCheckedTransaction(t.hash, 'testnet', { fetch: fakeRpc({ [A]: { [t.hash]: 'down' }, [B]: { [t.hash]: found(t.xdr) } }), servers })).rejects.toThrow(/a\.example did not answer/);
    await expect(crossCheckedTransaction(t.hash, 'testnet', { fetch: fakeRpc({ [A]: { [t.hash]: 'http500' }, [B]: { [t.hash]: found(t.xdr) } }), servers })).rejects.toThrow(/HTTP 500/);
    const half = { status: 'SUCCESS', envelopeXdr: t.xdr };
    await expect(crossCheckedTransaction(t.hash, 'testnet', { fetch: fakeRpc({ [A]: { [t.hash]: half }, [B]: { [t.hash]: found(t.xdr) } }), servers })).rejects.toThrow(/incomplete transaction/);
  });

  it('needs two different servers', async () => {
    await expect(crossCheckedTransaction(t.hash, 'testnet', { fetch: fakeRpc({}), servers: [A, A] })).rejects.toThrow(/Two different servers/);
  });

  it('names result codes, and does not crash on junk', () => {
    expect(resultCode(SUCCESS)).toBe('txSuccess');
    expect(resultCode(FAILED)).toBe('txFailed');
    expect(resultCode('junk')).toBe('unknown');
  });
});

describe('a recent transaction for the example button', () => {
  const h = (c: string) => c.repeat(64);
  it('takes the latest successful transaction a few ledgers back', async () => {
    const f = fakeRpc({}, {
      [A]: {
        getLatestLedger: { sequence: 1000 },
        getTransactions: { transactions: [
          { txHash: h('a'), status: 'SUCCESS', ledger: 990 },
          { txHash: h('b'), status: 'FAILED', ledger: 995 },
          { txHash: h('c'), status: 'SUCCESS', ledger: 996 },
          { txHash: h('d'), status: 'SUCCESS', ledger: 999 }, // too fresh: the other server may not have it yet
        ] },
      },
    });
    expect(await recentTransactionHash('testnet', { fetch: f, servers })).toBe(h('c'));
  });
  it('says so when the list is empty', async () => {
    const f = fakeRpc({}, { [A]: { getLatestLedger: { sequence: 1000 }, getTransactions: { transactions: [] } } });
    await expect(recentTransactionHash('testnet', { fetch: f, servers })).rejects.toThrow(/no recent transaction/);
  });
});

describe('warnings for a transaction already on the ledger', () => {
  it('turns "expired, will be rejected" into a note, and leaves every other warning alone', () => {
    const tx = new TransactionBuilder(new Account(kp(1).publicKey(), '7'), { fee: '100', networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.accountMerge({ destination: kp(2).publicKey() }))
      .setTimebounds(0, 1_700_000_000) // November 2023: long past
      .build();
    const e = explain({ xdr: tx.toXDR(), network: 'testnet', context: { now: 1_797_259_900 } });
    const before = e.warnings.map((w) => `${w.severity}:${w.code}`);
    expect(before).toEqual(expect.arrayContaining(['danger:EXPIRED', 'danger:ACCOUNT_MERGE']));
    const after = recordedWarnings(e.warnings);
    expect(after.map((w) => `${w.severity}:${w.code}`)).toEqual(before.map((x) => (x === 'danger:EXPIRED' ? 'info:EXPIRED' : x)));
    const note = after.find((w) => w.code === 'EXPIRED')!;
    expect(note.message).toMatch(/^This transaction expired at .*\. That is after it was recorded on the ledger, so it was valid then/);
    expect(note.message).not.toMatch(/will be rejected/);
    expect(e.warnings.find((w) => w.code === 'EXPIRED')!.severity).toBe('danger'); // the explanation itself is not changed
  });
});
