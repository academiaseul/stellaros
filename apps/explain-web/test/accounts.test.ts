import { describe, expect, it } from 'vitest';
import { Account, Asset, Keypair, Networks, Operation, StrKey, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { explain } from '@stellaros/explainer';
import { accountKey, checkAccounts, crossCheckedAccount, crossCheckedEntries, dataKey, decodeAccount, planChecks, signerFacts, trustlineKey, type AccountState } from '../src/accounts.js';
import { LookupError } from '../src/lookup.js';
import type { Fetch } from '../src/prices.js';

const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const G = (n: number) => kp(n).publicKey();
const A = 'https://a.example/';
const B = 'https://b.example/';
const servers = [A, B] as const;
const noSleep = async () => {};
const id = (g: string) => xdr.PublicKey.publicKeyTypeEd25519(StrKey.decodeEd25519PublicKey(g));

interface Acct {
  seq?: bigint;
  balance?: bigint;
  flags?: number;
  home?: string;
  thresholds?: [number, number, number, number];
  signers?: { key: xdr.SignerKey; weight: number }[];
}
const ed = (g: string) => xdr.SignerKey.signerKeyTypeEd25519(StrKey.decodeEd25519PublicKey(g));
function accountEntry(g: string, a: Acct = {}): string {
  return xdr.LedgerEntryData.account(
    new xdr.AccountEntry({
      accountId: id(g),
      balance: a.balance ?? 1_000_0000000n,
      seqNum: a.seq ?? 100n,
      numSubEntries: 0,
      inflationDest: null,
      flags: a.flags ?? 0,
      homeDomain: a.home ?? '',
      thresholds: Buffer.from(a.thresholds ?? [1, 0, 0, 0]),
      signers: (a.signers ?? []).map((s) => new xdr.Signer(s)),
      ext: xdr.AccountEntryExt.v0(),
    } as never),
  ).toXDR('base64');
}
function trustlineEntry(g: string, code: string, issuer: string, flags = 1): string {
  return xdr.LedgerEntryData.trustline(
    new xdr.TrustLineEntry({ accountId: id(g), asset: new Asset(code, issuer).toTrustLineXDRObject(), balance: 0n, limit: 10n ** 15n, flags, ext: xdr.TrustLineEntryExt.v0() } as never),
  ).toXDR('base64');
}
function dataEntry(g: string, name: string, value: string): string {
  return xdr.LedgerEntryData.data(new xdr.DataEntry({ accountId: id(g), dataName: name, dataValue: Buffer.from(value), ext: xdr.DataEntryExt.v0() } as never)).toXDR('base64');
}

type Ledger = Record<string, string>;
/** A fake RPC: each server answers getLedgerEntries from its own ledger; a function gives a different ledger per call. */
function fakeRpc(tables: Record<string, Ledger | ((call: number) => Ledger | 'down')>): Fetch & { calls: string[]; asked: string[][] } {
  const calls: string[] = [];
  const asked: string[][] = [];
  const n: Record<string, number> = {};
  const f = (async (url: string, init: { body: string }) => {
    const { method, params } = JSON.parse(init.body) as { method: string; params: { keys: string[] } };
    calls.push(`${url} ${method}`);
    asked.push(params.keys);
    const t = tables[url]!;
    const ledger = typeof t === 'function' ? t((n[url] = (n[url] ?? 0) + 1)) : t;
    if (ledger === 'down') throw new TypeError('network error');
    const entries = params.keys.filter((k) => k in ledger).map((key) => ({ key, xdr: ledger[key], lastModifiedLedgerSeq: 5 }));
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result: { entries, latestLedger: 10 } }) };
  }) as unknown as Fetch & { calls: string[]; asked: string[][] };
  f.calls = calls;
  f.asked = asked;
  return f;
}
const both = (ledger: Ledger) => fakeRpc({ [A]: ledger, [B]: ledger });
const USD = (issuer: number) => new Asset('USD', G(issuer));

function tx(seq: string, ops: xdr.Operation[], source = 1) {
  const b = new TransactionBuilder(new Account(G(source), seq), { fee: '100', networkPassphrase: Networks.TESTNET });
  for (const o of ops) b.addOperation(o);
  return explain({ xdr: b.setTimeout(0).build().toXDR(), network: 'testnet' });
}

describe('reading ledger entries from two servers', () => {
  it('returns what both servers agree on, and leaves out entries that do not exist', async () => {
    const ledger = { [accountKey(G(1))]: accountEntry(G(1)) };
    const f = both(ledger);
    const got = await crossCheckedEntries([accountKey(G(1)), accountKey(G(2)), accountKey(G(1))], 'testnet', { fetch: f, servers });
    expect([...got.keys()]).toEqual([accountKey(G(1))]);
    expect(f.calls).toEqual([`${A} getLedgerEntries`, `${B} getLedgerEntries`]);
    expect(f.asked[0]).toHaveLength(2); // duplicates asked once
  });
  it('asks nobody when there is nothing to read', async () => {
    const f = both({});
    expect((await crossCheckedEntries([], 'testnet', { fetch: f, servers })).size).toBe(0);
    expect(f.calls).toEqual([]);
  });
  it('tries again when the servers are a ledger apart, and accepts once they agree', async () => {
    const old = { [accountKey(G(1))]: accountEntry(G(1), { seq: 100n }) };
    const fresh = { [accountKey(G(1))]: accountEntry(G(1), { seq: 101n }) };
    const f = fakeRpc({ [A]: fresh, [B]: (call) => (call === 1 ? old : fresh) });
    const waits: number[] = [];
    const a = await crossCheckedAccount(G(1), 'testnet', { fetch: f, servers, sleep: async (ms) => void waits.push(ms) });
    expect(a?.sequence).toBe(101n);
    expect(waits).toEqual([1500]);
  });
  it('shows nothing when the servers keep disagreeing', async () => {
    const f = fakeRpc({ [A]: { [accountKey(G(1))]: accountEntry(G(1), { balance: 1n }) }, [B]: { [accountKey(G(1))]: accountEntry(G(1), { balance: 2n }) } });
    await expect(crossCheckedAccount(G(1), 'testnet', { fetch: f, servers, sleep: noSleep })).rejects.toThrow(/keep returning different account states/);
    expect(f.calls).toHaveLength(6);
  });
  it('shows nothing when one server says the account exists and the other says it does not', async () => {
    const f = fakeRpc({ [A]: { [accountKey(G(1))]: accountEntry(G(1)) }, [B]: {} });
    await expect(crossCheckedAccount(G(1), 'testnet', { fetch: f, servers, sleep: noSleep })).rejects.toBeInstanceOf(LookupError);
  });
  it('fails when a server is down, and refuses one server asked twice', async () => {
    const f = fakeRpc({ [A]: {}, [B]: () => 'down' });
    await expect(crossCheckedAccount(G(1), 'testnet', { fetch: f, servers, sleep: noSleep })).rejects.toBeInstanceOf(LookupError);
    await expect(crossCheckedAccount(G(1), 'testnet', { fetch: both({}), servers: [A, A] })).rejects.toThrow(/Two different servers/);
  });
  it('refuses an entry that was not asked for, and an entry of another account', async () => {
    const lying = (async () => ({ ok: true, status: 200, json: async () => ({ result: { entries: [{ key: accountKey(G(9)), xdr: accountEntry(G(9)) }] } }) })) as unknown as Fetch;
    await expect(crossCheckedAccount(G(1), 'testnet', { fetch: lying, servers })).rejects.toThrow(/not asked for/);
    const swapped = both({ [accountKey(G(1))]: accountEntry(G(2)) });
    await expect(crossCheckedAccount(G(1), 'testnet', { fetch: swapped, servers })).rejects.toThrow(/different account/);
    const wrongType = both({ [accountKey(G(1))]: dataEntry(G(1), 'x', '1') });
    await expect(crossCheckedAccount(G(1), 'testnet', { fetch: wrongType, servers })).rejects.toThrow(/data entry where a account entry/);
  });
  it('refuses more than 100 entries', async () => {
    const keys = Array.from({ length: 101 }, (_, i) => dataKey(G(1), `k${i}`));
    await expect(crossCheckedEntries(keys, 'testnet', { fetch: both({}), servers })).rejects.toThrow(/too many/);
  });
  it('says an account does not exist when neither server has it', async () => {
    expect(await crossCheckedAccount(G(1), 'testnet', { fetch: both({}), servers })).toBeUndefined();
  });
});

describe('decoding an account', () => {
  it('reads balance, sequence, thresholds, signers, home domain and issuer flags', () => {
    const a = decodeAccount(
      G(1),
      accountEntry(G(1), { balance: 321223642844n, seq: 7n, flags: 2 | 8, home: 'example.com', thresholds: [0, 1, 2, 3], signers: [{ key: ed(G(2)), weight: 2 }, { key: ed(G(3)), weight: 0 }, { key: xdr.SignerKey.signerKeyTypeHashX(Buffer.alloc(32, 7)), weight: 1 }] }),
    );
    expect(a.balance).toBe('32122.3642844');
    expect(a.sequence).toBe(7n);
    expect(a.thresholds).toEqual({ low: 1, medium: 2, high: 3 });
    expect(a.homeDomain).toBe('example.com');
    expect(a.flags).toEqual({ authRequired: false, authRevocable: true, authImmutable: false, authClawbackEnabled: true });
    // The master key has weight 0 and the weight-0 signer is gone: neither can sign.
    expect(a.signers.map((s) => [s.key.slice(0, 1), s.weight, s.kind, s.master])).toEqual([['G', 2, 'ed25519', false], ['X', 1, 'hash_x', false]]);
    expect(a.signers[0]!.key).toBe(G(2));
  });
  it('lists the own key first when it has weight', () => {
    const a = decodeAccount(G(1), accountEntry(G(1)));
    expect(a.signers).toEqual([{ key: G(1), weight: 1, kind: 'ed25519', master: true }]);
    expect(a.homeDomain).toBeUndefined();
  });
});

const state = (thresholds: [number, number, number], weights: number[], master = 0): AccountState => ({
  address: G(1),
  balance: '1',
  sequence: 1n,
  thresholds: { low: thresholds[0], medium: thresholds[1], high: thresholds[2] },
  signers: [...(master ? [{ key: G(1), weight: master, kind: 'ed25519' as const, master: true }] : []), ...weights.map((weight, i) => ({ key: G(10 + i), weight, kind: 'ed25519' as const, master: false }))],
  flags: { authRequired: false, authRevocable: false, authImmutable: false, authClawbackEnabled: false },
});
const texts = (s: AccountState) => signerFacts(s).map((f) => `${f.severity}: ${f.text}`).join('\n');

describe('what the signers mean', () => {
  it('one key that controls everything', () => {
    const t = texts(state([0, 0, 0], [], 1));
    expect(t).toMatch(/info: One key controls everything/);
    expect(t.split('\n')).toHaveLength(1);
  });
  it('a locked account', () => {
    expect(texts(state([0, 0, 0], []))).toMatch(/caution: No key has any weight/);
  });
  it('2 of 3: no single key pays, and one lost key is survivable', () => {
    const t = texts(state([2, 2, 2], [1, 1, 1]));
    expect(t).toMatch(/No single key can pay: payments need at least 2 signatures \(weight 2 of 3\)/);
    expect(t).toMatch(/No single key can change the signers or close the account/);
    expect(t).toMatch(/Losing any one key still leaves the others able to change the signers/);
  });
  it('threshold 0 with several keys: any one key pays alone', () => {
    expect(texts(state([0, 0, 0], [1, 1], 1))).toMatch(/Any one of the 3 keys can pay alone/);
  });
  it('names the keys that can act alone', () => {
    expect(texts(state([1, 2, 2], [2, 1, 1]))).toMatch(new RegExp(`One key can pay alone: ${G(10).slice(0, 4)}…${G(10).slice(-4)}\\.`));
  });
  it('3 of 3: one lost key locks the signer setup', () => {
    expect(texts(state([3, 3, 3], [1, 1, 1]))).toMatch(/caution: One lost key could lock this account's signer setup: without its heaviest key, the rest weigh 2, below the 3 needed/);
  });
  it('keys that cannot reach a threshold', () => {
    const t = texts(state([1, 1, 5], [1, 1]));
    expect(t).toMatch(/caution: Nobody can change the signers of this account: all keys together weigh 2, below the 5 needed/);
    expect(t).not.toMatch(/One lost key/);
  });
  it('flags signers that are not keys, and thresholds out of order', () => {
    const s = state([3, 2, 2], [1, 1, 1]);
    s.signers[0] = { ...s.signers[0]!, key: StrKey.encodePreAuthTx(Buffer.alloc(32, 5)), kind: 'preauth_tx' };
    const t = texts(s);
    expect(t).toMatch(/caution: One signer is not an ordinary key/);
    expect(t).toMatch(/caution: Unusual thresholds: low 3, medium 2, high 2/);
  });
});

describe('what to read for a transaction', () => {
  it('signing accounts, paid destinations with their assets, and every issuer', () => {
    const e = tx('101', [
      Operation.payment({ destination: G(2), asset: USD(5), amount: '1' }),
      Operation.payment({ destination: G(2), asset: Asset.native(), amount: '1', source: G(3) }),
      Operation.changeTrust({ asset: new Asset('EUR', G(6)) }),
      Operation.createAccount({ destination: G(4), startingBalance: '2' }),
    ]);
    const p = planChecks(e);
    expect(p.signing.sort()).toEqual([G(1), G(3)].sort());
    expect(p.destinations).toEqual([{ address: G(2), assets: [{ code: 'USD', issuer: G(5) }] }]);
    expect(p.issuers.sort()).toEqual([G(5), G(6)].sort());
  });
});

describe('checking the accounts of a transaction', () => {
  const pay = (seq: string) => tx(seq, [Operation.payment({ destination: G(2), asset: USD(5), amount: '1' })]);
  const world = (over: Ledger = {}, drop: string[] = []): Ledger => {
    const l: Ledger = {
      [accountKey(G(1))]: accountEntry(G(1), { seq: 100n, thresholds: [1, 2, 2, 2], signers: [{ key: ed(G(7)), weight: 1 }] }),
      [accountKey(G(2))]: accountEntry(G(2)),
      [accountKey(G(5))]: accountEntry(G(5), { flags: 2, home: 'issuer.example' }),
      [trustlineKey(G(2), 'USD', G(5))]: trustlineEntry(G(2), 'USD', G(5)),
      ...over,
    };
    for (const k of drop) delete l[k];
    return l;
  };

  it('a healthy payment: next sequence number, the signing weights, and the issuer can freeze', async () => {
    const b = new TransactionBuilder(new Account(G(1), '100'), { fee: '100', networkPassphrase: Networks.TESTNET }).addOperation(Operation.payment({ destination: G(2), asset: USD(5), amount: '1' })).setTimeout(0).build();
    b.sign(kp(1));
    const e = explain({ xdr: b.toXDR(), network: 'testnet' });
    const c = await checkAccounts(e, 'testnet', { fetch: both(world()), servers });
    expect(c.findings).toEqual([{ severity: 'info', text: expect.stringMatching(/Sequence number 101 is the next one/) }]);
    expect(c.counts).toEqual({ accounts: 1, destinations: 1, issuers: 1 });
    expect(c.signing[0]!.facts.length).toBeGreaterThan(0);
    const again = explain({ xdr: b.toXDR(), network: 'testnet', context: c.context });
    const codes = again.warnings.map((w) => w.code);
    expect(codes).toContain('ASSET_REVOCABLE');
    expect(codes).not.toContain('DESTINATION_NO_TRUSTLINE');
    expect(codes).not.toContain('DESTINATION_NOT_FOUND');
    expect(codes).not.toContain('ASSET_UNKNOWN');
    expect(again.thresholds[0]).toMatchObject({ weightNeeded: 2, weightPresent: 1 });
  });
  it('destination missing, or without the trustline', async () => {
    const e = pay('100');
    const gone = await checkAccounts(e, 'testnet', { fetch: both(world({}, [accountKey(G(2)), trustlineKey(G(2), 'USD', G(5))])), servers });
    expect(gone.context.destinations).toEqual([{ address: G(2), exists: false, trustlines: [], memoRequired: false }]);
    const noLine = await checkAccounts(e, 'testnet', { fetch: both(world({}, [trustlineKey(G(2), 'USD', G(5))])), servers });
    expect(noLine.context.destinations![0]).toMatchObject({ exists: true, trustlines: [] });
  });
  it('a trustline the issuer has not authorised', async () => {
    const c = await checkAccounts(pay('100'), 'testnet', { fetch: both(world({ [trustlineKey(G(2), 'USD', G(5))]: trustlineEntry(G(2), 'USD', G(5), 0) })), servers });
    expect(c.findings.map((f) => f.text).join('\n')).toMatch(/has not authorised it/);
  });
  it('a destination that asks for a memo', async () => {
    const c = await checkAccounts(pay('100'), 'testnet', { fetch: both(world({ [dataKey(G(2), 'config.memo_required')]: dataEntry(G(2), 'config.memo_required', '1') })), servers });
    expect(c.context.destinations![0]!.memoRequired).toBe(true);
  });
  it('paying an issuer its own asset needs no trustline', async () => {
    const e = tx('100', [Operation.payment({ destination: G(5), asset: USD(5), amount: '1' })]);
    const f = both(world());
    const c = await checkAccounts(e, 'testnet', { fetch: f, servers });
    expect(c.context.destinations![0]!.trustlines).toEqual([`USD:${G(5)}`]);
    expect(f.asked[0]).not.toContain(trustlineKey(G(5), 'USD', G(5)));
  });
  it('sequence number already used, or not yet valid', async () => {
    const used = await checkAccounts(pay('99'), 'testnet', { fetch: both(world()), servers });
    expect(used.findings[0]).toMatchObject({ severity: 'danger', text: expect.stringMatching(/Sequence number 100 is already used/) });
    const later = await checkAccounts(pay('104'), 'testnet', { fetch: both(world()), servers });
    expect(later.findings[0]).toMatchObject({ severity: 'caution', text: expect.stringMatching(/4 other transaction\(s\) from this account must go first/) });
  });
  it('a recorded transaction gets no sequence finding', async () => {
    const c = await checkAccounts(pay('99'), 'testnet', { fetch: both(world()), servers, recorded: true });
    expect(c.findings).toEqual([]);
  });
  it('a missing signing account and a missing issuer are dangers', async () => {
    const c = await checkAccounts(pay('100'), 'testnet', { fetch: both(world({}, [accountKey(G(1)), accountKey(G(5))])), servers });
    const t = c.findings.map((f) => `${f.severity}: ${f.text}`).join('\n');
    expect(t).toMatch(new RegExp(`danger: Account ${G(1)} does not exist on testnet`));
    expect(t).toMatch(new RegExp(`danger: The issuer of USD, ${G(5)}, does not exist on testnet`));
    expect(c.context.assets).toEqual([{ code: 'USD', issuer: G(5) }]);
    expect(c.signing[0]).toEqual({ address: G(1), state: undefined, facts: [] });
  });
  it('never sends the transaction: only ledger keys leave', async () => {
    const f = both(world());
    await checkAccounts(pay('100'), 'testnet', { fetch: f, servers });
    expect(new Set(f.calls)).toEqual(new Set([`${A} getLedgerEntries`, `${B} getLedgerEntries`]));
    expect(f.asked[0]!.sort()).toEqual([accountKey(G(1)), accountKey(G(5)), accountKey(G(2)), dataKey(G(2), 'config.memo_required'), trustlineKey(G(2), 'USD', G(5))].sort());
  });
});
