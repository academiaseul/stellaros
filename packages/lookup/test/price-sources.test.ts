/** Two price sources, each read through two fake servers: when a dollar value may be shown. */
import { describe, expect, it } from 'vitest';
import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { explain } from '@stellaros/explainer';
import { CIRCLE_EURC, CIRCLE_USDC } from '../src/assets.js';
import { PriceError, REDSTONE, REDSTONE_ORACLE, REDSTONE_TOKENS, REFLECTOR, SOURCE_TOLERANCE_BP, differenceBp, guardedPrices, oracleCall, percent, priceNotes, sourcesDisagree, valuesIn } from '../src/prices.js';
import { FAKE_SERVERS, both, invoked, oracleServer, type History } from './price-fakes.js';

const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const servers = [...FAKE_SERVERS];
const T = 1_797_275_400n; // a Reflector tick
const R = 1_797_275_270n; // RedStone stamps any second
const NOW = 1_797_275_600n;
// The values measured on mainnet on 2026-12-14.
const reflector: History = { XLM: { [T.toString()]: 12_074_450_000_000n }, USDC: { [T.toString()]: 100_062_000_000_000n }, EURC: { [T.toString()]: 107_482_700_000_000n } };
const redstone: History = { XLM: { [R.toString()]: 12_060_344n }, USDC: { [R.toString()]: 99_981_950n }, EURC: { [R.toString()]: 107_416_083n } };
const read = (a: ReturnType<typeof oracleServer>, b: ReturnType<typeof oracleServer> = a, tickers = ['XLM', 'USDC']) => guardedPrices(tickers, { fetch: both(a, b), servers, now: NOW });

const payment = explain({
  xdr: new TransactionBuilder(new Account(kp(1).publicKey(), '1'), { fee: '1000', networkPassphrase: Networks.PUBLIC })
    .addOperation(Operation.payment({ destination: kp(2).publicKey(), asset: new Asset('USDC', CIRCLE_USDC), amount: '2500' }))
    .addOperation(Operation.payment({ destination: kp(2).publicKey(), asset: new Asset('USDC', kp(4).publicKey()), amount: '7' }))
    .setTimeout(0)
    .build()
    .toXDR(),
  network: 'mainnet',
});

describe('how each oracle is asked', () => {
  it('RedStone is asked by token contract, and the three contracts are those of XLM and Circle USDC and EURC on mainnet', () => {
    expect(REDSTONE_TOKENS).toEqual({
      XLM: Asset.native().contractId(Networks.PUBLIC),
      USDC: new Asset('USDC', CIRCLE_USDC).contractId(Networks.PUBLIC),
      EURC: new Asset('EURC', CIRCLE_EURC).contractId(Networks.PUBLIC),
    });
    const call = invoked(oracleCall('lastprice', [REDSTONE.asset('USDC')!], REDSTONE.contract));
    expect(call.contract).toBe(REDSTONE_ORACLE);
    expect(call.fn).toBe('lastprice');
    expect(REDSTONE.asset('DOGE')).toBeUndefined();
    expect(REFLECTOR.contract).not.toBe(REDSTONE.contract);
  });
});

describe('comparing the two sources (bigint, exact)', () => {
  const first = { price: 10_000_000_000_000_000n, decimals: 14 }; // $100
  it('puts 14 and 8 decimals on one scale', () => {
    expect(differenceBp(first, { price: 10_100_000_000n, decimals: 8 })).toBe(100n);
    expect(differenceBp(first, { price: 9_900_000_000n, decimals: 8 })).toBe(100n);
    expect(differenceBp({ price: 100_062_000_000_000n, decimals: 14 }, { price: 99_981_950n, decimals: 8 })).toBe(8n); // 8.0 bp, as measured
    expect(percent(8n)).toBe('0.08%');
    expect(percent(1234n)).toBe('12.34%');
  });
  it('exactly the tolerance is not a disagreement; one unit more is', () => {
    expect(sourcesDisagree(first, { price: 10_100_000_000n, decimals: 8 }, 100n)).toBe(false);
    expect(sourcesDisagree(first, { price: 10_100_000_001n, decimals: 8 }, 100n)).toBe(true);
    expect(sourcesDisagree(first, { price: 9_900_000_000n, decimals: 8 }, 100n)).toBe(false);
    expect(sourcesDisagree(first, { price: 9_899_999_999n, decimals: 8 }, 100n)).toBe(true);
    // The display rounds down, the test does not: 100.00…01 bp shows as 100 and still disagrees.
    expect(differenceBp(first, { price: 10_100_000_001n, decimals: 8 })).toBe(100n);
  });
  it('the tolerance is 1% for XLM and 0.5% for the stablecoins', () => {
    expect(SOURCE_TOLERANCE_BP).toEqual({ XLM: 100n, USDC: 50n, EURC: 50n });
  });
});

describe('both sources agree', () => {
  it('reports two sources, the difference, and values from the first source', async () => {
    const s = oracleServer(reflector, { redstone: { history: redstone } });
    const r = await read(s);
    expect(r.disagree).toBe(false);
    expect(r.assets.map((a) => [a.ticker, a.status, a.differenceBp])).toEqual([
      ['XLM', 'two_sources', 11n],
      ['USDC', 'two_sources', 8n],
    ]);
    expect(r.assets[1]!.second).toEqual({ ticker: 'USDC', price: 99_981_950n, decimals: 8, timestamp: R });
    const v = valuesIn(payment, r);
    expect(v.map((x) => x.value)).toEqual(['≈ $2,501.55', 'not priced (only XLM and Circle USDC and EURC are priced)', 'under $0.01']);
    expect(v[0]!.cents).toBe(250_155n);
    const notes = priceNotes(r).join('\n');
    expect(notes).toContain('USDC: Reflector $1.0006 at 2026-12-14 19:10 UTC; RedStone $0.9998 at 2026-12-14 19:07 UTC; 0.08% apart (limit 0.50%)');
    expect(notes).not.toMatch(/One source only|disagree/);
  });
  it('asks both servers for both oracles, and nothing else', async () => {
    const a = oracleServer(reflector, { redstone: { history: redstone } });
    const b = oracleServer(reflector, { redstone: { history: redstone } });
    await read(a, b, ['USDC']);
    for (const s of [a, b]) expect([...s.asked].sort()).toEqual(['redstone decimals', 'redstone lastprice USDC', 'reflector decimals', 'reflector lastprice USDC']);
  });
  it('one server a step behind on the second source: compared at the older moment', async () => {
    const hist = { ...redstone, XLM: { ...redstone.XLM, [(R - 300n).toString()]: 12_050_000n } };
    const behind = oracleServer(reflector, { redstone: { history: hist, latest: R - 300n } });
    const ahead = oracleServer(reflector, { redstone: { history: hist, latest: R } });
    const r = await read(behind, ahead, ['XLM']);
    expect(r.assets[0]!.status).toBe('two_sources');
    expect(r.assets[0]!.second?.timestamp).toBe(R - 300n);
    expect(ahead.asked).toContain('redstone price XLM');
  });
});

describe('the second source differs beyond the tolerance', () => {
  // XLM 1.5% above Reflector; USDC is fine.
  const far = { ...redstone, XLM: { [R.toString()]: 12_255_567n } };
  it('shows no dollar value at all, for any asset, and says which sources disagree, with both prices and times', async () => {
    const r = await read(oracleServer(reflector, { redstone: { history: far } }));
    expect(r.disagree).toBe(true);
    expect(r.assets.map((a) => a.status)).toEqual(['sources_disagree', 'two_sources']);
    const v = valuesIn(payment, r);
    expect(v.every((x) => x.cents === undefined)).toBe(true);
    expect(v.map((x) => x.value).join(' ')).not.toContain('$');
    expect(v[0]!.value).toBe('no value shown (the two price sources disagree)');
    const notes = priceNotes(r);
    expect(notes[0]).toBe('No US dollar values: the two price sources disagree on XLM, so none of their prices is used.');
    expect(notes[1]).toBe('XLM: the two price sources disagree. Reflector $0.1207 at 2026-12-14 19:10 UTC; RedStone $0.1225 at 2026-12-14 19:07 UTC; 1.50% apart (limit 1.00%).');
  });
  it('a stablecoin 0.6% apart is a disagreement too (limit 0.5%)', async () => {
    const r = await read(oracleServer(reflector, { redstone: { history: { ...redstone, USDC: { [R.toString()]: 99_460_000n } } } }));
    expect(r.assets.find((a) => a.ticker === 'USDC')!.status).toBe('sources_disagree');
  });
});

describe('the second source is unavailable', () => {
  const single = async (s: ReturnType<typeof oracleServer>, b = s) => {
    const r = await read(s, b);
    expect(r.disagree).toBe(false);
    expect(r.assets.map((a) => a.status)).toEqual(['one_source', 'one_source']);
    expect(valuesIn(payment, r)[0]!.value).toBe('≈ $2,501.55 (one source only)');
    return priceNotes(r)[1]!;
  };
  it('no price there: the value is shown and labelled as from one source', async () => {
    expect(await single(oracleServer(reflector))).toBe('USDC: Reflector $1.0006 at 2026-12-14 19:10 UTC. One source only, not cross-checked against a second: RedStone has no price for USDC.');
  });
  it('the contract cannot be read', async () => {
    expect(await single(oracleServer(reflector, { redstone: { history: redstone, broken: true } }))).toMatch(/One source only, not cross-checked against a second: a\.example could not read the price oracle\./);
  });
  it('its price is too old (as RedStone\'s EURC often is): one source, never an old price', async () => {
    const old = { EURC: { [(NOW - 12_177n).toString()]: 107_416_083n } };
    const r = await read(oracleServer(reflector, { redstone: { history: old } }), undefined, ['EURC']);
    expect(r.assets[0]).toMatchObject({ status: 'one_source', secondUnavailable: 'The latest RedStone EURC price is more than 30 minutes old.' });
    expect(r.assets[0]!.second).toBeUndefined();
  });
  it('the two servers disagree about the second source: it is not used, and the reason is given', async () => {
    const liar = oracleServer(reflector, { redstone: { history: { ...redstone, USDC: { [R.toString()]: 90_000_000n } } } });
    const r = await read(oracleServer(reflector, { redstone: { history: redstone } }), liar);
    expect(r.assets.map((a) => [a.ticker, a.status])).toEqual([
      ['XLM', 'two_sources'],
      ['USDC', 'one_source'],
    ]);
    expect(r.assets[1]!.secondUnavailable).toBe('The two servers disagree on the RedStone USDC price.');
    // The liar alone can never produce a "sources disagree": its price was not accepted.
    expect(r.disagree).toBe(false);
  });
  it('the servers disagree on its decimals', async () => {
    const r = await read(oracleServer(reflector, { redstone: { history: redstone } }), oracleServer(reflector, { redstone: { history: redstone, decimals: 9 } }));
    expect(r.assets[0]!.secondUnavailable).toMatch(/disagree on RedStone's decimals/);
  });
  it('only one server has a second-source price', async () => {
    const r = await read(oracleServer(reflector, { redstone: { history: redstone } }), oracleServer(reflector));
    expect(r.assets[0]).toMatchObject({ status: 'one_source', secondUnavailable: 'Only one server has a price for RedStone XLM.' });
  });
});

describe('the first source is still required', () => {
  it('no values when the servers disagree on Reflector, whatever RedStone says', async () => {
    const liar = oracleServer({ ...reflector, XLM: { [T.toString()]: 99_000_000_000_000n } }, { redstone: { history: redstone } });
    await expect(read(oracleServer(reflector, { redstone: { history: redstone } }), liar)).rejects.toThrow(/disagree on the XLM price/);
  });
  it('no values when a server is down', async () => {
    await expect(read(oracleServer(reflector), oracleServer(reflector, { fail: true }))).rejects.toBeInstanceOf(PriceError);
  });
  it('RedStone alone never prices an asset', async () => {
    const r = await read(oracleServer({ XLM: reflector.XLM! }, { redstone: { history: redstone } }));
    expect(r.assets[1]).toEqual({ ticker: 'USDC', status: 'no_price', toleranceBp: 50n });
    expect(valuesIn(payment, r)[0]!.value).toBe('no Reflector price');
  });
});

describe('how far one server can steer which price is used', () => {
  // Reflector has a price every 300 s; `late` answers "latest" with an older one of them.
  const steps = (n: bigint) => ({ ...reflector, XLM: { ...reflector.XLM, [(T - n).toString()]: 11_000_000_000_000n } });
  const lagging = (n: bigint) => read(oracleServer(steps(n), { latest: T - n }), oracleServer(steps(n)), ['XLM']);
  it('a server up to 10 minutes behind is followed (it may honestly be an update behind)', async () => {
    expect((await lagging(600n)).assets[0]!.first?.timestamp).toBe(T - 600n);
  });
  it('a server that answers with a 25-minute-old price is refused, though the price is real and under 30 minutes old', async () => {
    await expect(lagging(1500n)).rejects.toThrow(PriceError);
    await expect(lagging(1500n)).rejects.toThrow("The two servers' latest XLM prices are 25 minutes apart (a.example is behind); more than 10 minutes is not accepted.");
    await expect(lagging(601n)).rejects.toThrow(/10 minutes apart/);
  });
  it('the same for the second source: it is then not used, and the reason is given', async () => {
    const hist = { ...redstone, XLM: { ...redstone.XLM, [(R - 1200n).toString()]: 12_050_000n } };
    const r = await read(oracleServer(reflector, { redstone: { history: hist } }), oracleServer(reflector, { redstone: { history: hist, latest: R - 1200n } }), ['XLM']);
    expect(r.assets[0]).toMatchObject({ status: 'one_source', secondUnavailable: "The two servers' latest RedStone XLM prices are 20 minutes apart (b.example is behind); more than 10 minutes is not accepted." });
  });
  it('a price stamped in the future is not used (5 minutes of clock difference are allowed)', async () => {
    const at = (ts: bigint) => read(oracleServer({ XLM: { [ts.toString()]: 12_074_450_000_000n } }), undefined, ['XLM']);
    expect((await at(NOW + 300n)).assets[0]!.first?.timestamp).toBe(NOW + 300n);
    await expect(at(NOW + 301n)).rejects.toThrow(/^The latest XLM price is stamped in the future \(2026-12-14 19:1\d UTC\)\.$/);
  });
});
