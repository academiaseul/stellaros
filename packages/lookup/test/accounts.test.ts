import { describe, expect, it } from 'vitest';
import { Account, Asset, Claimant, getLiquidityPoolId, Keypair, LiquidityPoolAsset, LiquidityPoolId, Memo, MuxedAccount, Networks, Operation, StrKey, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { explain, type ExplainContext } from '@stellaros/explainer';
import { accountKey, assetsOf, checkAccounts, crossCheckedAccount, crossCheckedEntries, dataKey, decodeAccount, effectsOf, planChecks, signerFacts, signingLine, trustlineKey, type AccountState } from '../src/accounts.js';
import { assetIdentity, CIRCLE_EURC, CIRCLE_USDC, KNOWN_ISSUERS_NOTE } from '../src/assets.js';
import { LookupError } from '../src/rpc.js';
import { verdictFor } from '../src/verdict.js';
import type { Fetch } from '../src/rpc.js';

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
  /** Entries that raise the reserve, XLM promised to open offers, and sponsored entries. */
  subEntries?: number;
  selling?: bigint;
  sponsored?: number;
  sponsoring?: number;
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
      numSubEntries: a.subEntries ?? 0,
      inflationDest: null,
      flags: a.flags ?? 0,
      homeDomain: a.home ?? '',
      thresholds: Buffer.from(a.thresholds ?? [1, 0, 0, 0]),
      signers: (a.signers ?? []).map((s) => new xdr.Signer(s)),
      ext:
        a.selling === undefined && a.sponsored === undefined && a.sponsoring === undefined
          ? xdr.AccountEntryExt.v0()
          : xdr.AccountEntryExt.v1(
              new xdr.AccountEntryExtensionV1({
                liabilities: new xdr.Liabilities({ buying: 0n, selling: a.selling ?? 0n }),
                ext: xdr.AccountEntryExtensionV1Ext.v2(
                  new xdr.AccountEntryExtensionV2({ numSponsored: a.sponsored ?? 0, numSponsoring: a.sponsoring ?? 0, signerSponsoringIDs: [], ext: xdr.AccountEntryExtensionV2Ext.v0() } as never),
                ),
              } as never),
            ),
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
function fakeRpc(tables: Record<string, Ledger | ((call: number) => Ledger | 'down')>, latest: Record<string, number | undefined> = { [A]: 10, [B]: 10 }): Fetch & { calls: string[]; asked: string[][] } {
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
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result: { entries, latestLedger: latest[url] } }) };
  }) as unknown as Fetch & { calls: string[]; asked: string[][] };
  f.calls = calls;
  f.asked = asked;
  return f;
}
const both = (ledger: Ledger) => fakeRpc({ [A]: ledger, [B]: ledger });
const USD = (issuer: number) => new Asset('USD', G(issuer));

const PASS = { testnet: Networks.TESTNET, mainnet: Networks.PUBLIC } as const;
/** The XDR of a transaction from G(1) that never expires; `shape` replaces that with its own time bounds and conditions. */
function txXdr(seq: string, ops: xdr.Operation[], net: 'testnet' | 'mainnet' = 'testnet', shape: (b: TransactionBuilder) => void = (b) => void b.setTimeout(0)) {
  const b = new TransactionBuilder(new Account(G(1), seq), { fee: '100', networkPassphrase: PASS[net] });
  for (const o of ops) b.addOperation(o);
  shape(b);
  return b.build().toXDR();
}
const tx = (seq: string, ops: xdr.Operation[], net: 'testnet' | 'mainnet' = 'testnet') => explain({ xdr: txXdr(seq, ops, net), network: net });
/** The warning codes the Explainer gives once it is handed what the account checks found. */
const codesWith = (xdrB64: string, context: ExplainContext, net: 'testnet' | 'mainnet' = 'testnet') => explain({ xdr: xdrB64, network: net, context }).warnings.map((w) => w.code);
const lines = (c: { findings: { severity: string; text: string }[] }) => c.findings.map((f) => `${f.severity}: ${f.text}`).join('\n');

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
    const poor = texts(state([1, 5, 5], [1, 1]));
    expect(poor).toMatch(/caution: This account cannot pay: all keys together weigh 2, below the 5 needed/);
    expect(poor).toMatch(/caution: Nobody can change the signers of this account/);
  });
  it('several keys, each able to act alone, and the same for signer changes', () => {
    const two = texts(state([1, 2, 3], [2, 2, 1]));
    expect(two).toMatch(new RegExp(`info: 2 keys can pay alone: ${G(10).slice(0, 4)}…${G(10).slice(-4)}, ${G(11).slice(0, 4)}…${G(11).slice(-4)}\\.`));
    expect(two).toMatch(/No single key can change the signers or close the account: signer changes need at least 2 signatures \(weight 3 of 5\)/);
    const any = texts(state([0, 0, 0], [1, 1], 1));
    expect(any).toMatch(/info: Any one of the 3 keys can change the signers or close the account alone\./);
    expect(any).toMatch(/\(the account's own key\)|Any one of the 3 keys can pay alone/);
    expect(texts(state([1, 1, 2], [2, 1, 1]))).toMatch(/info: One key can change the signers or close the account alone: /);
  });
  it('a pre-authorised transaction or a hash is not counted as a key', () => {
    // The account's own key (weight 1) and one pre-authorised transaction (weight 1), thresholds 1/1/1.
    const s = state([1, 1, 1], [1], 1);
    s.signers[1] = { ...s.signers[1]!, key: StrKey.encodePreAuthTx(Buffer.alloc(32, 5)), kind: 'preauth_tx' };
    const t = texts(s);
    expect(t).not.toMatch(/Any one of the 2 keys/);
    expect(t).not.toMatch(/Losing any one key/);
    expect(t).not.toMatch(/One key controls everything/);
    expect(t).toMatch(/info: The one key, .*\(the account's own key\), can pay alone\./);
    expect(t).toMatch(/info: The one key, .*, can change the signers or close the account alone\./);
    expect(t).toMatch(/caution: One signer is not an ordinary key .*weight 1\).* It is not counted in the sentences above, which are about ordinary keys only/);
    // Two ordinary keys of weight 1 and a hash of weight 1, 2 needed: the hash does not make the lost-key check pass.
    const h = state([2, 2, 2], [1, 1, 1]);
    h.signers[2] = { ...h.signers[2]!, key: StrKey.encodeSha256Hash(Buffer.alloc(32, 6)), kind: 'hash_x' };
    const th = texts(h);
    expect(th).toMatch(/No single key can pay: payments need at least 2 signatures \(weight 2 of 2\)/);
    expect(th).toMatch(/caution: One lost key could lock this account's signer setup: without its heaviest key, the rest weigh 1, below the 2 needed/);
    expect(th).not.toMatch(/Losing any one key still leaves/);
    // Two of them: named together, each with its weight.
    h.signers[1] = { ...h.signers[1]!, key: StrKey.encodePreAuthTx(Buffer.alloc(32, 5)), kind: 'preauth_tx' };
    expect(texts(h)).toMatch(/caution: 2 signers are not an ordinary key .*weight 1; .*weight 1\).* They are not counted in the sentences above/);
  });
  it('only signers that are not keys: nobody holds a key', () => {
    const s = state([1, 1, 1], [1]);
    s.signers[0] = { ...s.signers[0]!, key: StrKey.encodePreAuthTx(Buffer.alloc(32, 5)), kind: 'preauth_tx' };
    const t = texts(s);
    expect(t).toMatch(/caution: No ordinary key has any weight/);
    expect(t).not.toMatch(/One key controls everything|Whoever holds it|can pay alone/);
    expect(t).toMatch(/caution: One signer is not an ordinary key/);
  });
  it('thresholds out of order: no sentence contradicts another', () => {
    // One key of weight 1; low 1, medium 2, high 1: it can change the signers but cannot pay.
    const a = texts(state([1, 2, 1], [], 1));
    expect(a).not.toMatch(/One key controls everything|can pay alone/);
    expect(a).toMatch(/caution: This account cannot pay: all keys together weigh 1, below the 2 needed/);
    expect(a).toMatch(/info: The one key, .*, can change the signers or close the account alone\./);
    expect(a).toMatch(/caution: Unusual thresholds: low 1, medium 2, high 1/);
    // Low above medium and high. Low is needed only from the account that SENDS a transaction; a
    // payment inside a transaction another account sends needs medium. So each key can act alone,
    // and saying "no single key can pay" would understate that.
    const b = texts(state([2, 1, 1], [1, 1]));
    expect(b).toMatch(/info: Any one of the 2 keys can pay alone\./);
    expect(b).toMatch(/info: Any one of the 2 keys can change the signers or close the account alone\./);
    expect(b).not.toMatch(/No single key|One lost key/);
    expect(b).toMatch(/caution: As the sending account of a transaction, this account needs weight 2 \(its low threshold\), which is more than the 1 a payment needs and the 1 a signer change needs\. That takes at least 2 signatures\. The sentences above say what a key can do through any transaction/);
    // Low above what all keys weigh: it cannot send its own transaction, but each key can still act through another account's.
    const c = texts(state([3, 1, 1], [1, 1]));
    expect(c).toMatch(/info: Any one of the 2 keys can pay alone\./);
    expect(c).not.toMatch(/cannot pay|Nobody can change/);
    expect(c).toMatch(/caution: As the sending account .* needs weight 3 .*All keys together weigh 2, so it cannot send a transaction of its own at all\./);
    // One key that reaches every threshold still "controls everything" when they are out of order.
    expect(texts(state([1, 2, 1], [], 2))).toMatch(/info: One key controls everything/);
  });
  it('flags signers that are not keys, and thresholds out of order', () => {
    const s = state([3, 2, 2], [1, 1, 1]);
    s.signers[0] = { ...s.signers[0]!, key: StrKey.encodePreAuthTx(Buffer.alloc(32, 5)), kind: 'preauth_tx' };
    const t = texts(s);
    expect(t).toMatch(/caution: One signer is not an ordinary key/);
    expect(t).toMatch(/caution: Unusual thresholds: low 3, medium 2, high 2/);
    expect(t).toMatch(/info: No single key can pay: payments need at least 2 signatures \(weight 2 of 2\)/);
    expect(t).toMatch(/caution: As the sending account .* needs weight 3 .*All ordinary keys together weigh 2, so it cannot send a transaction of its own at all\./);
  });
  it('never understates who can act alone when low is the highest threshold', () => {
    // The verifier's first case: low 3, medium 1, high 2; the account's own key weighs 2, one more key weighs 1.
    const a = texts(state([3, 1, 2], [1], 2));
    expect(a).toMatch(/info: Any one of the 2 keys can pay alone\./);
    expect(a).toMatch(new RegExp(`info: One key can change the signers or close the account alone: ${G(1).slice(0, 4)}…${G(1).slice(-4)} \\(the account's own key\\)\\.`));
    expect(a).not.toMatch(/No single key/);
    // The lost-key check uses the high threshold (2), not low (3): without the heaviest key the rest weigh 1.
    expect(a).toMatch(/caution: One lost key could lock this account's signer setup: without its heaviest key, the rest weigh 1, below the 2 needed to change signers\./);
    expect(a).toMatch(/caution: As the sending account of a transaction, this account needs weight 3 \(its low threshold\), which is more than the 1 a payment needs and the 2 a signer change needs\. That takes at least 2 signatures\./);
    // The second: low 5, medium 1, high 1, two keys of weight 1. It was said to be unable to pay.
    const b = texts(state([5, 1, 1], [1], 1));
    expect(b).not.toMatch(/cannot pay|Nobody can change/);
    expect(b).toMatch(/info: Any one of the 2 keys can pay alone\./);
    expect(b).toMatch(/info: Any one of the 2 keys can change the signers or close the account alone\./);
    expect(b).toMatch(/info: Losing any one key still leaves the others able to change the signers\./);
    // Low above medium only: the sentence names just the payment.
    expect(texts(state([2, 1, 2], [1, 1]))).toMatch(/which is more than the 1 a payment needs\. That takes/);
    // Rising thresholds: no such sentence.
    expect(texts(state([1, 2, 3], [1, 1, 1]))).not.toMatch(/As the sending account/);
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
    expect(p.fee).toBeUndefined();
  });
  it('for a fee-bump, also the account that pays the fee', () => {
    const inner = new TransactionBuilder(new Account(G(1), '100'), { fee: '100', networkPassphrase: Networks.TESTNET }).addOperation(Operation.payment({ destination: G(2), asset: Asset.native(), amount: '1' })).setTimeout(0).build();
    const bump = TransactionBuilder.buildFeeBumpTransaction(kp(8), '200', inner, Networks.TESTNET);
    const p = planChecks(explain({ xdr: bump.toXDR(), network: 'testnet' }));
    expect(p.fee).toBe(G(8));
    expect(p.signing).toEqual([G(1), G(8)]);
  });
  it('what earlier operations set up for later ones', () => {
    const e = tx('101', [
      Operation.createAccount({ destination: G(4), startingBalance: '2' }),
      Operation.changeTrust({ asset: USD(5), source: G(4) }),
      Operation.changeTrust({ asset: new Asset('EUR', G(6)), limit: '0', source: G(4) }), // removes: opens nothing
      Operation.setTrustLineFlags({ trustor: G(4), asset: USD(5), flags: { authorized: true }, source: G(5) }),
      Operation.setTrustLineFlags({ trustor: G(3), asset: USD(5), flags: { authorized: false }, source: G(5) }),
      Operation.createAccount({ destination: G(4), startingBalance: '2' }),
    ]);
    const fx = effectsOf(e);
    // Every step is kept, in order: what counts for an operation is the last one before it.
    expect([...fx.accounts]).toEqual([[G(4), [{ index: 0, on: true }, { index: 5, on: true }]]]);
    expect([...fx.lines]).toEqual([
      [`${G(4)}|USD:${G(5)}`, [{ index: 1, on: true }]],
      [`${G(4)}|EUR:${G(6)}`, [{ index: 2, on: false }]],
    ]);
    expect([...fx.authorised]).toEqual([
      [`${G(4)}|USD:${G(5)}`, [{ index: 3, on: true }]],
      [`${G(3)}|USD:${G(5)}`, [{ index: 4, on: false }]],
    ]);
  });
  it('an authorisation counts only from the asset\'s issuer; closing an account and the older "allow trust" are steps too', () => {
    const fx = effectsOf(
      tx('101', [
        Operation.setTrustLineFlags({ trustor: G(4), asset: USD(5), flags: { authorized: true } }), // from G(1), not the issuer: it fails on chain
        Operation.setTrustLineFlags({ trustor: G(4), asset: USD(5), flags: { clawbackEnabled: false }, source: G(5) }), // does not touch the authorisation
        Operation.allowTrust({ trustor: G(4), assetCode: 'USD', authorize: true, source: G(5) }),
        Operation.allowTrust({ trustor: G(4), assetCode: 'USD', authorize: 2, source: G(5) }), // keeps offers only: a payment fails
        Operation.accountMerge({ destination: G(2), source: G(4) }),
      ]),
    );
    expect([...fx.authorised]).toEqual([[`${G(4)}|USD:${G(5)}`, [{ index: 2, on: true }, { index: 3, on: false }]]]);
    expect([...fx.accounts]).toEqual([[G(4), [{ index: 4, on: false }]]]);
  });
  it('finds assets inside pool shares, conversion paths and "allow trust", so their issuers are read', () => {
    const e = tx('101', [
      Operation.changeTrust({ asset: new LiquidityPoolAsset(Asset.native(), USD(5), 30) }),
      Operation.pathPaymentStrictSend({ sendAsset: Asset.native(), sendAmount: '1', destination: G(2), destAsset: Asset.native(), destMin: '1', path: [new Asset('HOP', G(6)), USD(5)] }),
      Operation.allowTrust({ trustor: G(2), assetCode: 'MINE', authorize: true, source: G(7) }),
      Operation.manageBuyOffer({ selling: Asset.native(), buying: new Asset('BUY', G(8)), buyAmount: '1', price: '1' }),
    ]);
    expect(assetsOf(e)).toEqual([
      { code: 'USD', issuer: G(5) },
      { code: 'HOP', issuer: G(6) },
      { code: 'MINE', issuer: G(7) },
      { code: 'BUY', issuer: G(8) },
    ]);
    expect(planChecks(e).issuers).toEqual([G(5), G(6), G(7), G(8)]);
  });
  it('reads the account a "create account" creates and the account a closure pays into', () => {
    const p = planChecks(tx('101', [Operation.createAccount({ destination: G(4), startingBalance: '2' }), Operation.accountMerge({ destination: G(6), source: G(3) }), Operation.payment({ destination: G(6), asset: Asset.native(), amount: '1' })]));
    expect(p.destinations).toEqual([{ address: G(6), assets: [] }]);
    expect(p.others).toEqual([G(4)]); // G(6) is read as a payment destination already
  });
});

describe('checking the accounts of a transaction', () => {
  const payOps = [Operation.payment({ destination: G(2), asset: USD(5), amount: '1' })];
  const payXdr = (seq: string) => txXdr(seq, payOps);
  const pay = (seq: string) => tx(seq, payOps);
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
    expect(c.findings).toEqual([{ severity: 'info', text: expect.stringMatching(/Sequence number 101 is the next one.*it can be submitted now/) }, { severity: 'info', text: KNOWN_ISSUERS_NOTE.testnet }]);
    expect(c.signing[0]).toMatchObject({ address: G(1), role: 'signs' });
    expect(signingLine(c.signing[0]!, 'testnet')).toMatch(/^Signs for this transaction\. Balance 1000 XLM · thresholds low 2, medium 2, high 2 · 2 key\(s\) with weight\.$/);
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
    // The Explainer turns that context into its own warnings.
    expect(codesWith(payXdr('100'), gone.context)).toContain('DESTINATION_NOT_FOUND');
    expect(codesWith(payXdr('100'), gone.context)).not.toContain('DESTINATION_NO_TRUSTLINE');
    expect(codesWith(payXdr('100'), noLine.context)).toContain('DESTINATION_NO_TRUSTLINE');
    expect(codesWith(payXdr('100'), noLine.context)).not.toContain('DESTINATION_NOT_FOUND');
  });
  it('a trustline the issuer has not authorised', async () => {
    const c = await checkAccounts(pay('100'), 'testnet', { fetch: both(world({ [trustlineKey(G(2), 'USD', G(5))]: trustlineEntry(G(2), 'USD', G(5), 0) })), servers });
    expect(c.findings.map((f) => f.text).join('\n')).toMatch(/has not authorised it/);
  });
  it('a destination that asks for a memo', async () => {
    const c = await checkAccounts(pay('100'), 'testnet', { fetch: both(world({ [dataKey(G(2), 'config.memo_required')]: dataEntry(G(2), 'config.memo_required', '1') })), servers });
    expect(c.context.destinations![0]!.memoRequired).toBe(true);
    expect(codesWith(payXdr('100'), c.context)).toContain('MEMO_REQUIRED_SEP29');
    const withMemo = txXdr('100', payOps, 'testnet', (b) => void b.addMemo(Memo.text('42')).setTimeout(0));
    expect(codesWith(withMemo, c.context)).not.toContain('MEMO_REQUIRED_SEP29');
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
    const c = await checkAccounts(pay('99'), 'testnet', { fetch: both(world()), servers, recorded: 'SUCCESS' });
    expect(c.findings).toEqual([{ severity: 'info', text: KNOWN_ISSUERS_NOTE.testnet }]);
  });
  it('a missing signing account and a missing issuer are dangers', async () => {
    const c = await checkAccounts(pay('100'), 'testnet', { fetch: both(world({}, [accountKey(G(1)), accountKey(G(5))])), servers });
    const t = c.findings.map((f) => `${f.severity}: ${f.text}`).join('\n');
    expect(t).toMatch(new RegExp(`danger: Account ${G(1)} does not exist on testnet`));
    expect(t).toMatch(new RegExp(`danger: The issuer of USD, ${G(5)}, does not exist on testnet`));
    expect(c.context.assets).toEqual([{ code: 'USD', issuer: G(5), verified: false }]);
    expect(c.signing[0]).toEqual({ address: G(1), role: 'signs', state: undefined, facts: [] });
    expect(signingLine(c.signing[0]!, 'testnet')).toBe('Signs for this transaction. Does not exist on testnet.');
    // For a transaction already on the ledger the account may simply have been closed since.
    const rec = await checkAccounts(pay('100'), 'testnet', { fetch: both(world({}, [accountKey(G(1))])), servers, recorded: 'SUCCESS' });
    expect(lines(rec)).toContain('the transaction will fail if submitted now (it may have been closed since).');
  });
  it('never sends the transaction: only ledger keys leave', async () => {
    const f = both(world());
    await checkAccounts(pay('100'), 'testnet', { fetch: f, servers });
    expect(new Set(f.calls)).toEqual(new Set([`${A} getLedgerEntries`, `${B} getLedgerEntries`]));
    expect(f.asked[0]!.sort()).toEqual([accountKey(G(1)), accountKey(G(5)), accountKey(G(2)), dataKey(G(2), 'config.memo_required'), trustlineKey(G(2), 'USD', G(5))].sort());
  });

  describe('whose asset it is', () => {
    const payAsset = (a: Asset, net: 'testnet' | 'mainnet') => txXdr('100', [Operation.payment({ destination: G(2), asset: a, amount: '1' })], net);
    const ledgerFor = (a: Asset): Ledger => ({
      [accountKey(G(1))]: accountEntry(G(1), { seq: 100n }),
      [accountKey(G(2))]: accountEntry(G(2)),
      [accountKey(a.getIssuer()!)]: accountEntry(a.getIssuer()!),
      [trustlineKey(G(2), a.getCode(), a.getIssuer()!)]: trustlineEntry(G(2), a.getCode(), a.getIssuer()!),
    });
    const check = async (a: Asset, net: 'testnet' | 'mainnet') => {
      const x = payAsset(a, net);
      const c = await checkAccounts(explain({ xdr: x, network: net }), net, { fetch: both(ledgerFor(a)), servers });
      return { c, warnings: explain({ xdr: x, network: net, context: c.context }).warnings };
    };

    it('mainnet: Circle USDC and EURC are known, and get no asset warning', async () => {
      for (const a of [new Asset('USDC', CIRCLE_USDC), new Asset('EURC', CIRCLE_EURC)]) {
        const { c, warnings } = await check(a, 'mainnet');
        expect(c.context.assets).toEqual([expect.objectContaining({ code: a.getCode(), verified: true })]);
        expect(warnings.filter((w) => w.code.startsWith('ASSET_'))).toEqual([]);
        expect(lines(c)).not.toContain('Not verified');
      }
    });
    it('mainnet: "USDC" from another issuer is a look-alike, a danger, even when everything else is in order', async () => {
      const { c, warnings } = await check(new Asset('USDC', G(5)), 'mainnet');
      expect(c.context.assets![0]).toMatchObject({ verified: false, lookalikeOf: `USDC issued by Circle (${CIRCLE_USDC})` });
      expect(warnings).toContainEqual(expect.objectContaining({ code: 'ASSET_LOOKALIKE', severity: 'danger', message: expect.stringContaining(`looks like USDC issued by Circle (${CIRCLE_USDC}) but has a different issuer`) }));
      expect(c.findings.filter((f) => f.severity !== 'info')).toEqual([]); // the accounts themselves are fine
    });
    it('mainnet: the code is compared without regard to case or easily confused characters, and EURC is covered too', () => {
      // A digit read as a letter, in any case, and any number of added digits.
      const usdc = `USDC issued by Circle (${CIRCLE_USDC})`;
      const eurc = `EURC issued by Circle (${CIRCLE_EURC})`;
      for (const code of ['U5DC', 'u5dc', 'USDC0', '0USDC', 'U5DC1', 'USDC00', 'USDC2026', 'U5DC00']) expect(assetIdentity(code, G(5), 'mainnet'), code).toEqual({ verified: false, lookalikeOf: usdc, differs: 'both' });
      for (const code of ['3URC', '3urc', 'EURC1', '3URC24']) expect(assetIdentity(code, G(5), 'mainnet'), code).toEqual({ verified: false, lookalikeOf: eurc, differs: 'both' });
      // Not even from Circle's own account: that account does not issue this code as far as this tool knows.
      expect(assetIdentity('USDC0', CIRCLE_USDC, 'mainnet')).toEqual({ verified: false, lookalikeOf: usdc, differs: 'code' });
      expect(assetIdentity('USDC', G(5), 'mainnet')).toEqual({ verified: false, lookalikeOf: usdc, differs: 'issuer' });
      // Other names, not disguises: "not verified", never a danger.
      for (const code of ['USD', 'EUR', 'USDT', 'USDX', 'USD0', 'yUSDC', 'USDCx', 'EURCV']) expect(assetIdentity(code, G(5), 'mainnet'), code).toEqual({ verified: false });
      // The warning says what differs.
      const warned = (code: string, issuer: string) => {
        const x = new TransactionBuilder(new Account(G(1), '100'), { fee: '100', networkPassphrase: Networks.PUBLIC }).addOperation(Operation.changeTrust({ asset: new Asset(code, issuer) })).setTimebounds(0, 4_000_000_000).build().toXDR();
        const e = explain({ xdr: x, network: 'mainnet', context: { assets: [{ code, issuer, ...assetIdentity(code, issuer, 'mainnet') }] } });
        return e.warnings.find((q) => q.code === 'ASSET_LOOKALIKE')?.message;
      };
      expect(warned('USDC0', CIRCLE_USDC)).toMatch(/ but has a different code\.$/);
      expect(warned('USDC0', G(5))).toMatch(/ but has a different code and issuer\.$/);
      expect(warned('USDC', G(5))).toMatch(/ but has a different issuer\.$/);
      expect(assetIdentity('U5DC', G(5), 'testnet')).toEqual({ verified: false });
      expect(assetIdentity('usdc', G(5), 'mainnet')).toMatchObject({ lookalikeOf: expect.stringContaining('USDC issued by Circle') });
      expect(assetIdentity('USDc', CIRCLE_USDC, 'mainnet')).toMatchObject({ verified: false, lookalikeOf: expect.any(String) });
      expect(assetIdentity('EURC', CIRCLE_USDC, 'mainnet')).toMatchObject({ lookalikeOf: `EURC issued by Circle (${CIRCLE_EURC})` });
      expect(assetIdentity('USDC', CIRCLE_USDC, 'mainnet')).toEqual({ verified: true });
      expect(assetIdentity('USDC', CIRCLE_USDC, 'testnet')).toEqual({ verified: false });
    });
    it('mainnet: any other asset is "not verified", a caution, so the verdict is never green for an unknown issuer', async () => {
      const { c, warnings } = await check(new Asset('ABC', G(5)), 'mainnet');
      expect(c.context.assets).toEqual([expect.objectContaining({ code: 'ABC', verified: false })]);
      expect(warnings).toContainEqual(expect.objectContaining({ code: 'ASSET_UNVERIFIED', severity: 'caution' }));
      expect(c.findings).toContainEqual({ severity: 'info', text: KNOWN_ISSUERS_NOTE.mainnet });
    });
    it('testnet: no issuer is known, every asset is "not verified", and a note says what that means there', async () => {
      const { c, warnings } = await check(new Asset('USDC', G(5)), 'testnet');
      expect(c.context.assets![0]).toMatchObject({ verified: false });
      expect(c.context.assets![0]!.lookalikeOf).toBeUndefined();
      expect(warnings.map((w) => w.code)).toContain('ASSET_UNVERIFIED');
      expect(warnings.map((w) => w.code)).not.toContain('ASSET_LOOKALIKE');
      expect(c.findings).toContainEqual({ severity: 'info', text: KNOWN_ISSUERS_NOTE.testnet });
      expect(KNOWN_ISSUERS_NOTE.testnet).toMatch(/every asset on testnet/);
    });

    describe('safety net: every operation that can carry an asset', () => {
      const NOW = 1_800_000_000;
      const XLM = Asset.native();
      const poolOf = (a: Asset) => new LiquidityPoolAsset(XLM, a, 30);
      const poolId = (a: Asset) => Buffer.from(getLiquidityPoolId('constant_product', poolOf(a).getLiquidityPoolParameters())).toString('hex');
      /** One operation of each type that can name an asset, built around `a`. The asset's issuer is G(8) unless it is Circle's. */
      const named = (a: Asset): Record<string, xdr.Operation> => ({
        payment: Operation.payment({ destination: G(2), asset: a, amount: '1' }),
        'pathPaymentStrictReceive, as the asset sent': Operation.pathPaymentStrictReceive({ sendAsset: a, sendMax: '1', destination: G(2), destAsset: XLM, destAmount: '1' }),
        'pathPaymentStrictReceive, as the asset received': Operation.pathPaymentStrictReceive({ sendAsset: XLM, sendMax: '1', destination: G(2), destAsset: a, destAmount: '1' }),
        'pathPaymentStrictReceive, as a hop of the path': Operation.pathPaymentStrictReceive({ sendAsset: XLM, sendMax: '1', destination: G(2), destAsset: XLM, destAmount: '1', path: [a] }),
        'pathPaymentStrictSend, as the asset sent': Operation.pathPaymentStrictSend({ sendAsset: a, sendAmount: '1', destination: G(2), destAsset: XLM, destMin: '1' }),
        'pathPaymentStrictSend, as the asset received': Operation.pathPaymentStrictSend({ sendAsset: XLM, sendAmount: '1', destination: G(2), destAsset: a, destMin: '1' }),
        'pathPaymentStrictSend, as a hop of the path': Operation.pathPaymentStrictSend({ sendAsset: XLM, sendAmount: '1', destination: G(2), destAsset: XLM, destMin: '1', path: [new Asset('EURC', CIRCLE_EURC), a] }),
        'manageSellOffer, selling it': Operation.manageSellOffer({ selling: a, buying: XLM, amount: '1', price: '1' }),
        'manageSellOffer, buying it': Operation.manageSellOffer({ selling: XLM, buying: a, amount: '1', price: '1' }),
        'manageBuyOffer, selling it': Operation.manageBuyOffer({ selling: a, buying: XLM, buyAmount: '1', price: '1' }),
        'manageBuyOffer, buying it': Operation.manageBuyOffer({ selling: XLM, buying: a, buyAmount: '10', price: '1' }),
        'createPassiveSellOffer, selling it': Operation.createPassiveSellOffer({ selling: a, buying: XLM, amount: '1', price: '1' }),
        'createPassiveSellOffer, buying it': Operation.createPassiveSellOffer({ selling: new Asset('USDC', CIRCLE_USDC), buying: a, amount: '1', price: '1' }),
        changeTrust: Operation.changeTrust({ asset: a }),
        'changeTrust, removing it': Operation.changeTrust({ asset: a, limit: '0' }),
        'changeTrust for the shares of a pool that holds it': Operation.changeTrust({ asset: poolOf(a) }),
        allowTrust: Operation.allowTrust({ trustor: G(2), assetCode: a.getCode(), authorize: true, source: a.getIssuer()! }),
        setTrustLineFlags: Operation.setTrustLineFlags({ trustor: G(2), asset: a, flags: { authorized: true }, source: a.getIssuer()! }),
        clawback: Operation.clawback({ asset: a, amount: '1', from: G(2), source: a.getIssuer()! }),
        createClaimableBalance: Operation.createClaimableBalance({ asset: a, amount: '1', claimants: [new Claimant(G(2))] }),
        revokeTrustlineSponsorship: Operation.revokeTrustlineSponsorship({ account: G(2), asset: a }),
      });
      /** Operations that name a pool only by its ID: which assets it holds is not in the transaction. */
      const byPoolId = (a: Asset): Record<string, xdr.Operation> => ({
        liquidityPoolDeposit: Operation.liquidityPoolDeposit({ liquidityPoolId: poolId(a), maxAmountA: '1', maxAmountB: '1', minPrice: '1', maxPrice: '2' }),
        liquidityPoolWithdraw: Operation.liquidityPoolWithdraw({ liquidityPoolId: poolId(a), amount: '1', minAmountA: '1', minAmountB: '1' }),
        'revokeTrustlineSponsorship of pool shares': Operation.revokeTrustlineSponsorship({ account: G(2), asset: new LiquidityPoolId(poolId(a)) }),
        revokeLiquidityPoolSponsorship: Operation.revokeLiquidityPoolSponsorship({ liquidityPoolId: poolId(a) }),
      });
      /** A ledger on which nothing else is wrong: every account exists, every trustline is there and authorised, no issuer has special powers. */
      const healthy = (a: Asset): Ledger => {
        const l: Ledger = {};
        for (const g of [G(1), G(2), G(8), CIRCLE_USDC, CIRCLE_EURC]) l[accountKey(g)] = accountEntry(g, { seq: 100n });
        for (const x of [a, new Asset('USDC', CIRCLE_USDC)]) l[trustlineKey(G(2), x.getCode(), x.getIssuer()!)] = trustlineEntry(G(2), x.getCode(), x.getIssuer()!);
        return l;
      };
      const judge = async (ops: xdr.Operation[], a: Asset) => {
        const x = txXdr('100', ops, 'mainnet', (b) => void b.setTimebounds(0, NOW + 3600));
        const f = both(healthy(a));
        const c = await checkAccounts(explain({ xdr: x, network: 'mainnet', context: { now: NOW } }), 'mainnet', { fetch: f, servers, now: NOW });
        const e = explain({ xdr: x, network: 'mainnet', context: { ...c.context, now: NOW } });
        return { c, f, e, codes: e.warnings.map((w) => w.code), verdict: verdictFor(e, { checks: c }), note: c.findings.some((n) => n.text === KNOWN_ISSUERS_NOTE.mainnet) };
      };
      const fake = new Asset('USDC', G(8));
      const unknown = new Asset('ABC', G(8));
      const circle = new Asset('USDC', CIRCLE_USDC);

      it('the table covers every operation of the SDK that names an asset or a pool', () => {
        // Every operation the SDK can build, sorted by hand into those that name an asset (or a pool) and those that do not.
        // A new operation in the SDK fails this test until it is put in one list, and in the table if it names an asset.
        const withAsset = ['payment', 'pathPaymentStrictReceive', 'pathPaymentStrictSend', 'manageSellOffer', 'manageBuyOffer', 'createPassiveSellOffer', 'changeTrust', 'allowTrust', 'setTrustLineFlags', 'clawback', 'createClaimableBalance', 'revokeTrustlineSponsorship', 'liquidityPoolDeposit', 'liquidityPoolWithdraw', 'revokeLiquidityPoolSponsorship'];
        const without = [
          ...['accountMerge', 'bumpSequence', 'createAccount', 'inflation', 'manageData', 'setOptions', 'beginSponsoringFutureReserves', 'endSponsoringFutureReserves'],
          ...['revokeAccountSponsorship', 'revokeOfferSponsorship', 'revokeDataSponsorship', 'revokeSignerSponsorship'],
          // These name a claimable balance only by its ID: which asset it holds is not in the transaction (README, Limits).
          ...['claimClaimableBalance', 'clawbackClaimableBalance', 'revokeClaimableBalanceSponsorship'],
          // Contract calls: assets are found through the Stellar Asset Contract checks; a deployment is never fully explained (next test).
          ...['invokeHostFunction', 'extendFootprintTtl', 'restoreFootprint', 'createStellarAssetContract', 'invokeContractFunction', 'createCustomContract', 'uploadContractWasm'],
        ];
        expect(Object.keys(Operation).sort()).toEqual([...withAsset, ...without].sort());
        const covered = new Set([...Object.keys(named(fake)), ...Object.keys(byPoolId(fake))].map((k) => k.split(/[ ,]/)[0]));
        expect([...covered].sort()).toEqual([...withAsset].sort());
      });
      it('deploying the contract of a fake USDC is not fully explained, so it is never "clear" either', async () => {
        const r = await judge([Operation.createStellarAssetContract({ asset: fake })], fake);
        expect(r.e.completeness).toBe('partial');
        expect(r.verdict.level).toBe('block');
      });
      it('control: with Circle\'s own USDC the same operations can be "clear", so the table can tell the difference', async () => {
        for (const name of ['manageBuyOffer, buying it', 'manageSellOffer, buying it', 'pathPaymentStrictSend, as a hop of the path', 'changeTrust for the shares of a pool that holds it', 'payment']) {
          const r = await judge([named(circle)[name]!], circle);
          expect([name, r.verdict.level, r.verdict.text]).toEqual([name, 'clear', 'Fully explained. No warnings, including the account checks.']);
          expect(r.note).toBe(false);
        }
      });
      for (const name of Object.keys(named(fake))) {
        it(`${name}: a fake USDC is a danger, never "clear", and its issuer is read`, async () => {
          const r = await judge([named(fake)[name]!], fake);
          expect(r.f.asked[0]).toContain(accountKey(G(8)));
          expect(r.c.context.assets).toContainEqual(expect.objectContaining({ code: 'USDC', issuer: G(8), verified: false, lookalikeOf: `USDC issued by Circle (${CIRCLE_USDC})` }));
          expect(r.e.warnings).toContainEqual(expect.objectContaining({ code: 'ASSET_LOOKALIKE', severity: 'danger', opIndex: 0 }));
          expect(r.verdict.level).toBe('block');
          // "Not verified means..." is explained only when a "not verified" warning is shown.
          expect(r.note).toBe(r.codes.includes('ASSET_UNVERIFIED'));
        });
        it(`${name}: an unknown issuer is "not verified", never "clear", with the note that says what that means`, async () => {
          const r = await judge([named(unknown)[name]!], unknown);
          expect(r.e.warnings).toContainEqual(expect.objectContaining({ code: 'ASSET_UNVERIFIED', severity: 'caution', opIndex: 0 }));
          expect(r.codes).not.toContain('ASSET_UNKNOWN');
          expect(r.verdict.level).not.toBe('clear');
          expect(r.note).toBe(true);
        });
      }
      for (const name of Object.keys(byPoolId(fake))) {
        it(`${name}: a pool named only by its ID is never "clear", because its assets were not read`, async () => {
          const r = await judge([byPoolId(fake)[name]!], fake);
          expect(r.e.warnings).toContainEqual(expect.objectContaining({ code: 'POOL_ASSETS_NOT_READ', severity: 'caution', opIndex: 0 }));
          expect(r.verdict.level).toBe('review');
          expect(r.note).toBe(false); // no "not verified" warning is shown, so no note about it
          // When the same transaction names the pool's assets (it opens the trustline for its shares), they are checked.
          const both2 = await judge([named(fake)['changeTrust for the shares of a pool that holds it']!, byPoolId(fake)[name]!], fake);
          expect(both2.e.warnings).toContainEqual(expect.objectContaining({ code: 'ASSET_LOOKALIKE', severity: 'danger', opIndex: 1 }));
          expect(both2.codes).not.toContain('POOL_ASSETS_NOT_READ');
          expect(both2.verdict.level).toBe('block');
        });
      }
    });
  });

  describe('what earlier operations of the same transaction set up', () => {
    const without = (...drop: string[]) => world({}, drop);
    const run = async (ops: xdr.Operation[], ledger: Ledger, recorded?: 'SUCCESS' | 'FAILED') => {
      const x = txXdr('100', ops);
      const c = await checkAccounts(explain({ xdr: x, network: 'testnet' }), 'testnet', { fetch: both(ledger), servers, recorded });
      return { c, codes: codesWith(x, c.context), text: lines(c) };
    };
    const create = (n: number) => Operation.createAccount({ destination: G(n), startingBalance: '5' });
    const xlmTo = (n: number) => Operation.payment({ destination: G(n), asset: Asset.native(), amount: '1' });
    const usdTo = (n: number) => Operation.payment({ destination: G(n), asset: USD(5), amount: '1' });

    it('a destination created by an earlier operation is a note, not "will fail"', async () => {
      const { c, codes, text } = await run([create(2), xlmTo(2)], without(accountKey(G(2)), trustlineKey(G(2), 'USD', G(5))));
      expect(text).toContain(`info: Destination ${G(2)} does not exist yet; this transaction creates it (operation 1) before paying it.`);
      expect(c.findings.filter((f) => f.severity === 'danger')).toEqual([]);
      expect(c.context.destinations).toEqual([{ address: G(2), exists: true, trustlines: [], memoRequired: false }]);
      expect(codes).not.toContain('DESTINATION_NOT_FOUND');
      // Already on the ledger, and the account is gone today: what the transaction did is in the past.
      const past = await run([create(2), xlmTo(2)], without(accountKey(G(2)), trustlineKey(G(2), 'USD', G(5))), 'SUCCESS');
      expect(past.text).toContain(`info: Destination ${G(2)} does not exist on the ledger today; this transaction created it (operation 1) before paying it.`);
      expect(past.text).not.toMatch(/ yet|creates it/);
      expect(past.c.findings.filter((f) => f.severity !== 'info')).toEqual([]);
      // Recorded as failed: it created nothing.
      const failed = await run([create(2), xlmTo(2)], without(accountKey(G(2)), trustlineKey(G(2), 'USD', G(5))), 'FAILED');
      expect(failed.text).toContain(`info: Destination ${G(2)} does not exist on the ledger today; this transaction would have created it (operation 1) before paying it, but it failed.`);
      expect(failed.text).not.toMatch(/transaction created| yet|creates it/);
    });
    it('created only after the payment: it still fails', async () => {
      const { c, codes, text } = await run([xlmTo(2), create(2)], without(accountKey(G(2)), trustlineKey(G(2), 'USD', G(5))));
      expect(text).not.toContain('does not exist yet');
      expect(c.context.destinations![0]!.exists).toBe(false);
      expect(codes).toContain('DESTINATION_NOT_FOUND');
    });
    it('a signing account created by an earlier operation is a note; one used before it is created is a danger', async () => {
      const ledger = without(accountKey(G(2)), trustlineKey(G(2), 'USD', G(5)));
      const ok = await run([create(2), Operation.changeTrust({ asset: USD(5), source: G(2) })], ledger);
      expect(ok.text).toContain(`info: Account ${G(2)} does not exist yet; this transaction creates it (operation 1) before it is first used (operation 2).`);
      expect(ok.c.findings.filter((f) => f.severity === 'danger')).toEqual([]);
      const made = ok.c.signing.find((a) => a.address === G(2))!;
      expect(made).toMatchObject({ state: undefined, createdByOp: 0, facts: [] });
      expect(signingLine(made, 'testnet')).toBe('Signs for this transaction. Does not exist on testnet yet; this transaction creates it (operation 1).');
      const past = await run([create(2), Operation.changeTrust({ asset: USD(5), source: G(2) })], ledger, 'SUCCESS');
      expect(past.text).toContain(`info: Account ${G(2)} does not exist on the ledger today; this transaction created it (operation 1) before it was first used (operation 2).`);
      expect(past.text).not.toMatch(/ yet|creates it/);
      expect(signingLine(past.c.signing.find((a) => a.address === G(2))!, 'testnet', 'SUCCESS')).toBe('Signs for this transaction. Does not exist on testnet today; this transaction created it (operation 1).');
      const failed = await run([create(2), Operation.changeTrust({ asset: USD(5), source: G(2) })], ledger, 'FAILED');
      expect(failed.text).toContain(`info: Account ${G(2)} does not exist on the ledger today; this transaction would have created it (operation 1) before it was first used (operation 2), but it failed.`);
      expect(signingLine(failed.c.signing.find((a) => a.address === G(2))!, 'testnet', 'FAILED')).toBe('Signs for this transaction. Does not exist on testnet today; this transaction would have created it (operation 1), but it failed.');
      const late = await run([Operation.changeTrust({ asset: USD(5), source: G(2) }), create(2)], ledger);
      expect(late.text).toContain(`danger: Account ${G(2)} does not exist on testnet, so it cannot sign or pay: the transaction will fail.`);
    });
    it('the source of the transaction must exist already: creating it inside does not help', async () => {
      const { text } = await run([create(1), xlmTo(2)], without(accountKey(G(1))));
      expect(text).toContain(`danger: Account ${G(1)} does not exist on testnet`);
    });
    it('a trustline opened by an earlier operation is a note, not "no trustline"', async () => {
      const ops = [Operation.changeTrust({ asset: USD(5), source: G(2) }), usdTo(2)];
      const { c, codes, text } = await run(ops, without(trustlineKey(G(2), 'USD', G(5))));
      expect(text).toContain(`info: Destination ${G(2)} has no trustline for USD yet; this transaction creates it (operation 1) before the payment.`);
      expect(c.context.destinations![0]!.trustlines).toEqual([`USD:${G(5)}`]);
      expect(codes).not.toContain('DESTINATION_NO_TRUSTLINE');
      expect(c.findings.filter((f) => f.severity === 'danger')).toEqual([]);
      const past = await run(ops, without(trustlineKey(G(2), 'USD', G(5))), 'SUCCESS');
      expect(past.text).toContain(`info: Destination ${G(2)} has no trustline for USD today; this transaction created one (operation 1) before the payment.`);
      expect((await run(ops, without(trustlineKey(G(2), 'USD', G(5))), 'FAILED')).text).toContain(`info: Destination ${G(2)} has no trustline for USD today; this transaction would have created one (operation 1) before the payment, but it failed.`);
      const late = await run([usdTo(2), Operation.changeTrust({ asset: USD(5), source: G(2) })], without(trustlineKey(G(2), 'USD', G(5))));
      expect(late.codes).toContain('DESTINATION_NO_TRUSTLINE');
    });
    it('an account created and given a trustline in the same transaction, then paid', async () => {
      const ops = [create(2), Operation.changeTrust({ asset: USD(5), source: G(2) }), usdTo(2)];
      const { c, codes } = await run(ops, without(accountKey(G(2)), trustlineKey(G(2), 'USD', G(5))));
      expect(c.findings.filter((f) => f.severity === 'danger')).toEqual([]);
      expect(codes).not.toContain('DESTINATION_NOT_FOUND');
      expect(codes).not.toContain('DESTINATION_NO_TRUSTLINE');
    });
    it('a new trustline to an issuer that must approve each holder: a danger unless the transaction also authorises it', async () => {
      const strict = { ...without(trustlineKey(G(2), 'USD', G(5))), [accountKey(G(5))]: accountEntry(G(5), { flags: 1 }) };
      const open = Operation.changeTrust({ asset: USD(5), source: G(2) });
      const allow = Operation.setTrustLineFlags({ trustor: G(2), asset: USD(5), flags: { authorized: true }, source: G(5) });
      expect((await run([open, usdTo(2)], strict)).text).toMatch(/danger: The issuer of USD must approve each holder, and this transaction does not authorise the new trustline/);
      expect((await run([open, allow, usdTo(2)], strict)).c.findings.filter((f) => f.severity === 'danger')).toEqual([]);
      expect((await run([open, usdTo(2), allow], strict)).text).toMatch(/does not authorise the new trustline/);
    });
    it('a trustline authorised by an earlier operation is a note, not "will fail"', async () => {
      const frozen = world({ [trustlineKey(G(2), 'USD', G(5))]: trustlineEntry(G(2), 'USD', G(5), 0) });
      const allow = Operation.setTrustLineFlags({ trustor: G(2), asset: USD(5), flags: { authorized: true }, source: G(5) });
      const ok = await run([allow, usdTo(2)], frozen);
      expect(ok.text).toContain(`info: Destination ${G(2)}'s trustline for USD is not authorised yet; this transaction authorises it (operation 1) before the payment.`);
      expect(ok.text).not.toMatch(/has not authorised it/);
      expect((await run([allow, usdTo(2)], frozen, 'SUCCESS')).text).toContain(`info: Destination ${G(2)}'s trustline for USD is not authorised today; this transaction authorised it (operation 1) before the payment.`);
      expect((await run([allow, usdTo(2)], frozen, 'FAILED')).text).toContain(`info: Destination ${G(2)}'s trustline for USD is not authorised today; this transaction would have authorised it (operation 1) before the payment, but it failed.`);
      expect((await run([usdTo(2), allow], frozen)).text).toMatch(/danger: .*has not authorised it/);
      // The older operation for the same thing.
      const old = await run([Operation.allowTrust({ trustor: G(2), assetCode: 'USD', authorize: true, source: G(5) }), usdTo(2)], frozen);
      expect(old.text).toContain('this transaction authorises it (operation 1)');
    });
    it('an "authorisation" from an account that is not the issuer does not count: the payment still fails', async () => {
      const frozen = world({ [trustlineKey(G(2), 'USD', G(5))]: trustlineEntry(G(2), 'USD', G(5), 0) });
      // From G(1), the transaction's source, which does not issue USD: on chain this operation fails.
      const notIssuer = Operation.setTrustLineFlags({ trustor: G(2), asset: USD(5), flags: { authorized: true } });
      const r = await run([notIssuer, usdTo(2)], frozen);
      expect(r.text).not.toContain('this transaction authorises it');
      expect(r.text).toMatch(/danger: .*holds a trustline for USD, but the issuer has not authorised it/);
    });

    describe('undone again before the payment: the last state counts', () => {
      const allow = (authorized: boolean) => Operation.setTrustLineFlags({ trustor: G(2), asset: USD(5), flags: { authorized }, source: G(5) });
      const open = (limit?: string) => Operation.changeTrust({ asset: USD(5), source: G(2), ...(limit ? { limit } : {}) });
      const dangers = (c: { findings: { severity: string; text: string }[] }) => c.findings.filter((f) => f.severity === 'danger').map((f) => f.text);

      it('authorised, then de-authorised, then paid: a danger, not "this transaction authorises it"', async () => {
        const frozen = world({ [trustlineKey(G(2), 'USD', G(5))]: trustlineEntry(G(2), 'USD', G(5), 0) });
        const r = await run([allow(true), allow(false), usdTo(2)], frozen);
        expect(r.text).not.toContain('this transaction authorises it');
        expect(dangers(r.c)).toEqual([`Destination ${G(2)}'s trustline for USD loses its authorisation in this transaction (operation 2) before the payment (operation 3): the payment will fail.`]);
        // The older operation taking it away, and an authorised trustline on the ledger that the transaction freezes first.
        const old = await run([Operation.allowTrust({ trustor: G(2), assetCode: 'USD', authorize: false, source: G(5) }), usdTo(2)], world());
        expect(dangers(old.c)).toEqual([expect.stringContaining('loses its authorisation in this transaction (operation 1) before the payment (operation 2)')]);
        // Taken away and given back before the payment: nothing to report.
        const back = await run([allow(false), allow(true), usdTo(2)], world());
        expect(back.c.findings.filter((f) => f.severity !== 'info')).toEqual([]);
        expect(back.text).not.toContain('authoris');
      });
      it('trustline opened, then removed, then paid: a danger, not "this transaction creates it"', async () => {
        const r = await run([open(), open('0'), usdTo(2)], without(trustlineKey(G(2), 'USD', G(5))));
        expect(r.text).not.toContain('this transaction creates it');
        expect(dangers(r.c)).toEqual([`Destination ${G(2)}'s trustline for USD is removed by this transaction (operation 2) before the payment (operation 3): the payment will fail.`]);
        expect(r.c.context.destinations![0]!.trustlines).toEqual([]);
        expect(r.codes).toContain('DESTINATION_NO_TRUSTLINE');
        // A trustline that is on the ledger and removed before the payment.
        const gone = await run([open('0'), usdTo(2)], world());
        expect(dangers(gone.c)).toEqual([expect.stringContaining('is removed by this transaction (operation 1) before the payment (operation 2)')]);
        expect(gone.codes).toContain('DESTINATION_NO_TRUSTLINE');
        // Removed and opened again: a new trustline, which an approving issuer has not authorised.
        const strict = world({ [accountKey(G(5))]: accountEntry(G(5), { flags: 1 }) });
        const again = await run([open('0'), open(), usdTo(2)], strict);
        expect(dangers(again.c)).toEqual([expect.stringContaining('does not authorise the new trustline')]);
      });
      it('account created, then closed, then paid: a danger, not "creates it before paying it"', async () => {
        const r = await run([create(2), Operation.accountMerge({ destination: G(1), source: G(2) }), xlmTo(2)], without(accountKey(G(2)), trustlineKey(G(2), 'USD', G(5))));
        expect(r.text).not.toContain('before paying it');
        expect(dangers(r.c)).toEqual([`Destination ${G(2)} is closed by this transaction (operation 2) before it is paid (operation 3): the payment will fail.`]);
        expect(r.c.context.destinations![0]!.exists).toBe(false);
        expect(r.codes).toContain('DESTINATION_NOT_FOUND');
        // As a signer it was created before its first use: that part is a note.
        expect(r.text).toContain(`info: Account ${G(2)} does not exist yet; this transaction creates it (operation 1) before it is first used (operation 2).`);
        // An account on the ledger that the transaction closes and then pays.
        const closed = await run([Operation.accountMerge({ destination: G(1), source: G(2) }), xlmTo(2)], world());
        expect(dangers(closed.c)).toEqual([expect.stringContaining(`Destination ${G(2)} is closed by this transaction (operation 1) before it is paid (operation 2)`)]);
        // Closed and created again before the payment: fine.
        const reborn = await run([Operation.accountMerge({ destination: G(1), source: G(2) }), create(2), xlmTo(2)], world());
        expect(dangers(reborn.c)).toEqual([]);
        expect(reborn.c.context.destinations![0]!.exists).toBe(true);
      });
      it('an account that is closed and then used again as the source of an operation', async () => {
        const r = await run([Operation.accountMerge({ destination: G(1), source: G(2) }), Operation.changeTrust({ asset: USD(5), source: G(2) })], world());
        expect(dangers(r.c)).toEqual([`Account ${G(2)} is closed by this transaction (operation 1) before it is used again (operation 2): the transaction will fail.`]);
      });
    });

    describe('creating an account, and closing one into another', () => {
      const dangers = (c: { findings: { severity: string; text: string }[] }) => c.findings.filter((f) => f.severity === 'danger').map((f) => f.text);
      const mergeInto = (n: number) => Operation.accountMerge({ destination: G(n) });
      it('"create account" for an account that already exists will fail', async () => {
        const f = both(world());
        const c = await checkAccounts(tx('100', [create(2)]), 'testnet', { fetch: f, servers });
        expect(f.asked[0]).toContain(accountKey(G(2))); // the new account is read, though nothing is "paid" to it
        expect(dangers(c)).toEqual([`Operation 1 creates account ${G(2)}, but it already exists on testnet: the transaction will fail. To send XLM to an existing account, use a payment.`]);
        expect(c.counts.destinations).toBe(1);
        // Not there yet: nothing to report.
        expect(dangers((await run([create(2)], without(accountKey(G(2))))).c)).toEqual([]);
        // Created twice by the same transaction.
        const twice = await run([create(2), create(2)], without(accountKey(G(2))));
        expect(dangers(twice.c)).toEqual([expect.stringContaining(`Operation 2 creates account ${G(2)}, but an earlier operation of this transaction (operation 1) already creates it`)]);
        // Closed by the transaction and then created again: that works.
        expect(dangers((await run([Operation.accountMerge({ destination: G(1), source: G(2) }), create(2)], world())).c)).toEqual([]);
      });
      it('closing an account into one that does not exist will fail', async () => {
        const f = both(without(accountKey(G(2))));
        const c = await checkAccounts(tx('100', [mergeInto(2)]), 'testnet', { fetch: f, servers });
        expect(f.asked[0]).toContain(accountKey(G(2)));
        expect(dangers(c)).toEqual([`Operation 1 closes an account and sends its XLM to ${G(2)}, which does not exist on testnet: the transaction will fail.`]);
        expect(dangers((await run([mergeInto(2)], world())).c)).toEqual([]);
        // Into an account the transaction creates first: fine. Into one it has just closed: fails.
        expect(dangers((await run([create(2), mergeInto(2)], without(accountKey(G(2))))).c)).toEqual([]);
        const intoClosed = await run([Operation.accountMerge({ destination: G(1), source: G(2) }), Operation.accountMerge({ destination: G(2), source: G(5) })], world());
        expect(dangers(intoClosed.c)).toEqual([expect.stringContaining(`sends its XLM to ${G(2)}, which this transaction closes first (operation 1)`)]);
      });
      it('says neither of a transaction that is already on the ledger: the account it created exists because of it', async () => {
        const c = await checkAccounts(tx('100', [create(2), mergeInto(9)]), 'testnet', { fetch: both(world()), servers, recorded: 'SUCCESS' });
        expect(c.findings).toEqual([]);
      });
      it('closing an account into itself will fail, also through its muxed address', async () => {
        // G(1) is the transaction's source; merging into itself fails.
        const c1 = await checkAccounts(tx('100', [mergeInto(1)]), 'testnet', { fetch: both(world()), servers });
        expect(dangers(c1)).toEqual([`Operation 1 closes account ${G(1)} into itself, which the network rejects as malformed: the transaction will fail.`]);
        // An operation with its own source equal to the destination fails the same way.
        const c2 = await checkAccounts(tx('100', [Operation.accountMerge({ destination: G(2), source: G(2) })]), 'testnet', { fetch: both(world()), servers });
        expect(dangers(c2)).toEqual([`Operation 1 closes account ${G(2)} into itself, which the network rejects as malformed: the transaction will fail.`]);
        // A muxed address of the same account is still the same account.
        const muxed = new MuxedAccount(new Account(G(1), '0'), '7').accountId();
        const c3 = await checkAccounts(tx('100', [Operation.accountMerge({ destination: muxed, source: G(1) })]), 'testnet', { fetch: both(world()), servers });
        expect(dangers(c3)).toEqual([`Operation 1 closes account ${G(1)} into itself, which the network rejects as malformed: the transaction will fail.`]);
        // Different account that exists: no danger.
        const c4 = await checkAccounts(tx('100', [mergeInto(2)]), 'testnet', { fetch: both(world()), servers });
        expect(dangers(c4)).toEqual([]);
        // Recorded transaction: no findings.
        const c5 = await checkAccounts(tx('100', [mergeInto(1)]), 'testnet', { fetch: both(world()), servers, recorded: 'SUCCESS' });
        expect(c5.findings).toEqual([]);
      });
    });
  });

  describe('conditions on when the transaction becomes valid', () => {
    const NOW = 1_800_000_000; // 2027-01-15
    const at = async (seq: string, shape: (b: TransactionBuilder) => void, f: Fetch = both(world())) => {
      const c = await checkAccounts(explain({ xdr: txXdr(seq, payOps, 'testnet', shape), network: 'testnet' }), 'testnet', { fetch: f, servers, now: NOW });
      return { ...c.findings[0]!, c };
    };
    const next = async (shape: (b: TransactionBuilder) => void, f?: Fetch) => {
      const { severity, text } = await at('100', shape, f);
      return { severity, text };
    };
    it('none: the next sequence number can be submitted now', async () => {
      expect(await next((b) => void b.setTimeout(0))).toEqual({ severity: 'info', text: 'Sequence number 101 is the next one for the source account: it can be submitted now, once it has the signatures.' });
    });
    it('a start time: not "can be submitted now"', async () => {
      const f = await next((b) => void b.setTimebounds(1_893_456_000, 0));
      expect(f.severity).toBe('caution');
      expect(f.text).toBe('Sequence number 101 is the next one for the source account, but the transaction also sets when it is valid. It is not valid yet: not before 2030-01-01T00:00:00.000Z, which is still ahead.');
    });
    it('a first ledger, a minimum age and a ledger gap of the sequence number', async () => {
      const f = await next((b) => void b.setTimeout(0).setLedgerbounds(7_000_000, 0).setMinAccountSequenceAge(3600n).setMinAccountSequenceLedgerGap(5));
      expect(f.severity).toBe('caution');
      expect(f.text).not.toMatch(/can be submitted now/);
      expect(f.text).toContain('not before ledger 7000000');
      expect(f.text).toContain("only 3600 second(s) after the account's sequence number last changed");
      expect(f.text).toContain("only 5 ledger(s) after the account's sequence number last changed");
    });
    it('only a last ledger that is still ahead: can be submitted now, and it says until when', async () => {
      // The fake servers are at ledger 10.
      expect(await next((b) => void b.setTimeout(0).setLedgerbounds(0, 9_000_000))).toEqual({
        severity: 'info',
        text: 'Sequence number 101 is the next one for the source account: it can be submitted now, once it has the signatures. It is valid only before ledger 9000000; the network is at ledger 10.',
      });
    });
    it('a last ledger that has passed: a danger, never "can be submitted now"', async () => {
      const late = await next((b) => void b.setTimeout(0).setLedgerbounds(0, 5));
      expect(late).toEqual({
        severity: 'danger',
        text: 'Sequence number 101 is the next one for the source account, but it is too late: the transaction is valid only before ledger 5, and the network is already at ledger 10. It can no longer be submitted.',
      });
      // The last ledger itself is excluded, and the next ledger to close is 11: "before ledger 11" is too late, 12 is not.
      expect((await next((b) => void b.setTimeout(0).setLedgerbounds(0, 11))).severity).toBe('danger');
      expect((await next((b) => void b.setTimeout(0).setLedgerbounds(0, 12))).text).toMatch(/can be submitted now/);
    });
    it('uses the lower of the two servers\' ledger numbers, and says so when a server gives none', async () => {
      const apart = fakeRpc({ [A]: world(), [B]: world() }, { [A]: 10, [B]: 11 });
      const r = await at('100', (b) => void b.setTimeout(0).setLedgerbounds(0, 12), apart);
      expect(r.c.latestLedger).toBe(10);
      expect(r.text).toMatch(/can be submitted now.* the network is at ledger 10\./);
      const silent = fakeRpc({ [A]: world(), [B]: world() }, { [A]: 10, [B]: undefined });
      const u = await at('100', (b) => void b.setTimeout(0).setLedgerbounds(3, 5), silent);
      expect(u.c.latestLedger).toBeUndefined();
      expect(u.severity).toBe('caution');
      expect(u.text).not.toMatch(/can be submitted now/);
      expect(u.text).toContain('Not checked against the ledger, so it may not be valid now: not before ledger 3; only before ledger 5.');
    });
    it('a time limit that has passed: never "can be submitted now"', async () => {
      const x = txXdr('100', payOps, 'testnet', (b) => void b.setTimebounds(0, 1000)); // expired in 1970
      const r = await next((b) => void b.setTimebounds(0, 1000));
      expect(r.text).toBe('Sequence number 101 is the next one for the source account, but the transaction has expired (it was valid until 1970-01-01T00:16:40.000Z): it can no longer be submitted.');
      expect(r.text).not.toMatch(/can be submitted now/);
      // The danger itself is the Explainer's EXPIRED warning, so it is counted once.
      expect(r.severity).toBe('info');
      expect(codesWith(x, { now: NOW })).toContain('EXPIRED');
      // Still ahead: fine. The clock is the one handed in, as for the Explainer.
      expect((await next((b) => void b.setTimebounds(0, NOW + 60))).text).toMatch(/can be submitted now/);
      expect((await next((b) => void b.setTimebounds(0, NOW - 60))).text).toMatch(/has expired/);
    });
    it('a start time or first ledger that has already come is satisfied', async () => {
      expect(await next((b) => void b.setTimebounds(1000, 0))).toEqual({ severity: 'info', text: 'Sequence number 101 is the next one for the source account: it can be submitted now, once it has the signatures.' });
      expect((await next((b) => void b.setTimebounds(NOW - 1, 0))).severity).toBe('info');
      expect((await next((b) => void b.setTimebounds(NOW + 1, 0))).severity).toBe('caution');
      // The next ledger to close is 11.
      expect((await next((b) => void b.setTimeout(0).setLedgerbounds(11, 0))).text).toMatch(/can be submitted now/);
      expect((await next((b) => void b.setTimeout(0).setLedgerbounds(12, 0))).text).toContain('It is not valid yet: not before ledger 12 (the network is at ledger 10).');
    });
    it('a minimum sequence number: the account must be at it or above, and below the transaction\'s own number', async () => {
      // The account is at 100. txXdr's first argument is the account's number the builder starts from: the transaction gets that plus one.
      const min = (n: string) => (b: TransactionBuilder) => void b.setTimeout(0).setMinAccountSequence(n);
      // Already used: 91 is not above 100, whatever the minimum.
      const used = await at('90', min('50'));
      expect(used).toMatchObject({ severity: 'danger', text: 'Sequence number 91 is already used: the account is at 100. This transaction can no longer be submitted (it may already have been).' });
      // Not there yet: the account must first reach 150.
      const early = await at('200', min('150'));
      expect(early).toMatchObject({ severity: 'caution', text: 'Not valid yet: this transaction sets a minimum sequence number, so the account must be at 150 or above (and below 201), and it is at 100. Other transactions from this account must go first.' });
      // Inside the range: a gap is allowed, which it is not without a minimum.
      const ok = await at('200', min('100'));
      expect(ok).toMatchObject({ severity: 'info', text: 'Sequence number 201 can be used: the account is at 100, inside the range this transaction accepts (100 up to 200): it can be submitted now, once it has the signatures.' });
      expect((await at('200', (b) => void b.setTimeout(0))).text).toMatch(/^Not valid yet: the account is at sequence 100 and this transaction has 201, so 100 other transaction/);
      // The other conditions still apply with a minimum.
      expect((await at('200', (b) => void b.setTimeout(0).setMinAccountSequence('100').setLedgerbounds(0, 5))).severity).toBe('danger');
    });
  });

  describe('a fee-bump', () => {
    const inner = new TransactionBuilder(new Account(G(1), '100'), { fee: '100', networkPassphrase: Networks.TESTNET }).addOperation(Operation.payment({ destination: G(2), asset: USD(5), amount: '1' })).setTimeout(0).build();
    const bump = (payer: number) => explain({ xdr: TransactionBuilder.buildFeeBumpTransaction(kp(payer), '200', inner, Networks.TESTNET).toXDR(), network: 'testnet' });

    it('reads the account paying the fee and lists it as such', async () => {
      const f = both(world({ [accountKey(G(8))]: accountEntry(G(8), { thresholds: [1, 2, 2, 2] }) }));
      const c = await checkAccounts(bump(8), 'testnet', { fetch: f, servers });
      expect(f.asked[0]).toContain(accountKey(G(8)));
      expect(c.counts.accounts).toBe(2);
      expect(c.signing.map((a) => [a.address, a.role])).toEqual([[G(1), 'signs'], [G(8), 'pays the fee']]);
      const payer = c.signing[1]!;
      expect(signingLine(payer, 'testnet')).toMatch(/^Pays the fee for this transaction \(fee-bump\) and signs for that\. Balance /);
      expect(payer.facts.map((x) => x.text).join('\n')).toMatch(/This account cannot pay/); // its signer facts are shown too
      expect(c.findings.filter((x) => x.severity === 'danger')).toEqual([]);
    });
    it('a fee account that does not exist is a danger', async () => {
      const c = await checkAccounts(bump(8), 'testnet', { fetch: both(world()), servers });
      expect(lines(c)).toContain(`danger: Account ${G(8)}, which pays the fee, does not exist on testnet: the transaction will fail.`);
      expect(signingLine(c.signing[1]!, 'testnet')).toBe('Pays the fee for this transaction (fee-bump) and signs for that. Does not exist on testnet.');
    });
    it('the same when the missing fee account also signs an operation inside: the message is still about the fee', async () => {
      const both2 = new TransactionBuilder(new Account(G(1), '100'), { fee: '100', networkPassphrase: Networks.TESTNET }).addOperation(Operation.payment({ destination: G(2), asset: Asset.native(), amount: '1', source: G(8) })).setTimeout(0).build();
      const e = explain({ xdr: TransactionBuilder.buildFeeBumpTransaction(kp(8), '200', both2, Networks.TESTNET).toXDR(), network: 'testnet' });
      const c = await checkAccounts(e, 'testnet', { fetch: both(world()), servers });
      expect(c.signing.find((a) => a.address === G(8))!.role).toBe('signs and pays the fee');
      expect(c.findings.filter((f) => f.severity === 'danger').map((f) => f.text)).toEqual([`Account ${G(8)}, which pays the fee and also signs inside the transaction, does not exist on testnet: the transaction will fail.`]);
    });
    it('an account that signs inside and pays the fee is listed once, with both roles', async () => {
      const c = await checkAccounts(bump(1), 'testnet', { fetch: both(world()), servers });
      expect(c.signing.map((a) => [a.address, a.role])).toEqual([[G(1), 'signs and pays the fee']]);
      expect(signingLine(c.signing[0]!, 'testnet')).toMatch(/^Signs for this transaction and pays its fee \(fee-bump\)\./);
    });
  });
});

describe('XLM the sender does not have', () => {
  const xlm = (amount: string, to = 2, source?: string) => Operation.payment({ destination: G(to), asset: Asset.native(), amount, ...(source ? { source } : {}) });
  const usd = Operation.payment({ destination: G(2), asset: USD(5), amount: '1' });
  /** G(1) holds 10 XLM: 9 can be sent, 1 is the reserve. */
  const run = async (ops: xdr.Operation[], from: Acct = {}, recorded?: 'SUCCESS' | 'FAILED') => {
    const ledger = {
      [accountKey(G(1))]: accountEntry(G(1), { balance: 10_0000000n, ...from }),
      [accountKey(G(2))]: accountEntry(G(2)),
      [accountKey(G(3))]: accountEntry(G(3)),
      [accountKey(G(5))]: accountEntry(G(5)),
      [trustlineKey(G(2), 'USD', G(5))]: trustlineEntry(G(2), 'USD', G(5)),
    };
    const x = txXdr('100', ops);
    const c = await checkAccounts(explain({ xdr: x, network: 'testnet' }), 'testnet', { fetch: both(ledger), servers, ...(recorded ? { recorded } : {}) });
    return { short: c.findings.filter((f) => f.text.includes('can send at most')), verdict: verdictFor(explain({ xdr: x, network: 'testnet', context: c.context }), { checks: c }).level };
  };
  const none = async (...a: Parameters<typeof run>) => expect((await run(...a)).short).toEqual([]);
  const at = async (max: string, ...a: Parameters<typeof run>) => {
    const { short } = await run(...a);
    expect(short).toHaveLength(1);
    expect(short[0]!.severity).toBe('danger');
    expect(short[0]!.text).toContain(`can send at most ${max} XLM now`);
    return short[0]!.text;
  };

  it('a payment above what can be sent is a danger and blocks; one that fits is not flagged', async () => {
    expect(await at('9', [xlm('5000')])).toBe(
      `Operation 1 sends 5000 XLM from ${G(1)}, which can send at most 9 XLM now (balance 10 XLM; 1 XLM is held back as reserve or for its open offers): the transaction will fail unless more XLM arrives or is freed first.`,
    );
    expect((await run([xlm('5000')])).verdict).toBe('block');
    expect((await run([xlm('9')])).verdict).toBe('review'); // only because these test transactions never expire
    await none([xlm('9')]);
    await at('9', [xlm('9.0000001')]);
  });
  it('counts the reserve of other entries, sponsorship and open offers', async () => {
    await at('7.5', [xlm('8')], { subEntries: 3 });
    await at('6', [xlm('8')], { selling: 3_0000000n });
    await at('8', [xlm('9')], { sponsoring: 2 });
    await none([xlm('10')], { sponsored: 2 });
    await at('0', [xlm('1')], { balance: 5000000n });
  });
  it('adds up several payments and new accounts, and names the one that does not fit', async () => {
    expect(await at('4', [xlm('5'), usd, xlm('5', 3)])).toContain('Operation 3 sends 5 XLM');
    expect(await at('4', [xlm('5'), Operation.createAccount({ destination: G(9), startingBalance: '5' })])).toContain('Operation 2 sends 5 XLM');
    await none([xlm('5'), xlm('4', 3)]);
  });
  it('checks the account an operation sends from, and counts XLM an earlier operation pays in', async () => {
    expect(await at('9', [usd, xlm('9.5')])).toContain(`from ${G(1)}`);
    await none([xlm('500', 1, G(3)), xlm('400')]);
    await at('9', [xlm('400'), xlm('500', 1, G(3))]);
    expect(await at('999', [xlm('2000', 2, G(3))])).toContain(`from ${G(3)}`);
  });
  it('says nothing when the balance is not certain', async () => {
    await none([Operation.manageSellOffer({ selling: USD(5), buying: Asset.native(), amount: '1', price: '1' }), xlm('5000')]);
    await none([Operation.claimClaimableBalance({ balanceId: `00000000${'ab'.repeat(32)}` }), xlm('5000')]);
    await none([xlm('5000', 1)]); // to itself: nothing moves
    // Removing a trustline can free reserve, so the whole balance counts, and no more than that.
    await none([Operation.changeTrust({ asset: USD(5), limit: '0' }), xlm('10')]);
    await at('10', [Operation.changeTrust({ asset: USD(5), limit: '0' }), xlm('11')]);
  });
  it('amounts and balances of zero are read, not refused', async () => {
    // The usual way to open an account for someone else: the sponsor pays the reserve, so it starts with 0 XLM.
    await none([Operation.beginSponsoringFutureReserves({ sponsoredId: G(9) }), Operation.createAccount({ destination: G(9), startingBalance: '0' }), Operation.endSponsoringFutureReserves({ source: G(9) })]);
    await none([usd], { balance: 0n, sponsored: 2 });
    await at('0', [xlm('4')], { balance: 0n, sponsored: 2 });
    // Paid in by the first operation, sent on by the second.
    await none([xlm('5', 1, G(3)), xlm('4')], { balance: 0n, sponsored: 2 });
    await at('5', [xlm('5', 1, G(3)), xlm('6')], { balance: 0n, sponsored: 2 });
  });
  it("says nothing about a transaction already on the ledger: the balance read is today's", async () => {
    await none([xlm('5000')], {}, 'SUCCESS');
    await none([xlm('5000')], {}, 'FAILED');
  });
});
