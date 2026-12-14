import { describe, expect, it } from 'vitest';
import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import { explain } from '@stellaros/explainer';
import {
  PriceError,
  REFLECTOR_CEX_ORACLE,
  amountsIn,
  crossCheckedPrices,
  formatPrice,
  formatUsd,
  oracleCall,
  tickerFor,
  usdCents,
} from '../src/prices.js';
import { CIRCLE_EURC, CIRCLE_USDC } from '../src/assets.js';
import { FAKE_SERVERS, both, invoked, oracleServer } from './price-fakes.js';

const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const D = 14;
const NOW = 1_797_081_900n;
const T = 1_797_081_600n;

describe('which assets are priced', () => {
  it('prices XLM and Circle USDC and EURC only', () => {
    expect(tickerFor({ kind: 'native', code: 'XLM' })).toBe('XLM');
    expect(tickerFor({ kind: 'classic', code: 'USDC', issuer: CIRCLE_USDC })).toBe('USDC');
    expect(tickerFor({ kind: 'classic', code: 'EURC', issuer: CIRCLE_EURC })).toBe('EURC');
  });

  it('never prices a look-alike from another issuer', () => {
    expect(tickerFor({ kind: 'classic', code: 'USDC', issuer: kp(4).publicKey() })).toBeUndefined();
    expect(tickerFor({ kind: 'classic', code: 'EURC', issuer: CIRCLE_USDC })).toBeUndefined();
  });

  it('lists every amount of a mainnet transaction, the fee included', () => {
    const tx = new TransactionBuilder(new Account(kp(1).publicKey(), '1'), { fee: '1000', networkPassphrase: Networks.PUBLIC })
      .addOperation(Operation.payment({ destination: kp(2).publicKey(), asset: new Asset('USDC', CIRCLE_USDC), amount: '2500' }))
      .addOperation(Operation.payment({ destination: kp(2).publicKey(), asset: new Asset('USDC', kp(4).publicKey()), amount: '7' }))
      .addOperation(Operation.createAccount({ destination: kp(3).publicKey(), startingBalance: '5' }))
      .setTimeout(0)
      .build()
      .toXDR();
    const list = amountsIn(explain({ xdr: tx, network: 'mainnet' })).map((a) => [a.where, a.amount, a.ticker]);
    expect(list).toEqual([
      ['Operation 1: pays', '2500', 'USDC'],
      ['Operation 2: pays', '7', undefined],
      ['Operation 3: starting balance', '5', 'XLM'],
      ['Maximum fee', '0.0003', 'XLM'],
    ]);
  });
});

describe('dollar arithmetic (bigint only)', () => {
  const xlm = { price: 12_426_724_545_334n, decimals: D }; // $0.12426…
  it('multiplies and rounds half up to cents', () => {
    expect(usdCents('2500', { price: 100_030_253_963_853n, decimals: D })).toBe(250_076n); // $2,500.756… → $2,500.76
    expect(usdCents('150', xlm)).toBe(1_864n); // $18.64
    expect(usdCents('0.0000001', xlm)).toBe(0n);
    expect(usdCents('922337203685.4775807', xlm)).toBe(11_461_630_368_113n); // int64 max of XLM stays exact
  });
  it('formats', () => {
    expect(formatUsd(250_076n)).toBe('$2,500.76');
    expect(formatUsd(5n)).toBe('$0.05');
    expect(formatUsd(0n, true)).toBe('under $0.01');
    expect(formatUsd(123_456_789_00n)).toBe('$123,456,789.00');
    expect(formatPrice(xlm)).toBe('$0.1242');
  });
});

const server = oracleServer;
const servers = [...FAKE_SERVERS];

describe('cross-checked prices', () => {
  const hist = { XLM: { [T.toString()]: 12_426_724_545_334n, [(T - 300n).toString()]: 12_400_000_000_000n }, USDC: { [T.toString()]: 100_030_253_963_853n } };

  it('asks the oracle contract on mainnet', () => {
    const call = invoked(oracleCall('decimals'));
    expect(call.contract).toBe(REFLECTOR_CEX_ORACLE);
    expect(call.fn).toBe('decimals');
  });

  it('returns a price both servers agree on', async () => {
    const got = await crossCheckedPrices(['XLM', 'USDC', 'XLM'], { fetch: both(server(hist), server(hist)), servers, now: NOW });
    expect(got.get('XLM')).toEqual({ ticker: 'XLM', price: 12_426_724_545_334n, decimals: D, timestamp: T });
    expect(got.get('USDC')?.price).toBe(100_030_253_963_853n);
  });

  it('compares at the same moment when one server is a step behind', async () => {
    const ahead = server(hist);
    const got = await crossCheckedPrices(['XLM'], { fetch: both(server(hist, { latest: T - 300n }), ahead), servers, now: NOW });
    expect(got.get('XLM')?.timestamp).toBe(T - 300n);
    expect(ahead.calls).toContain('price');
  });

  it('refuses when the servers disagree', async () => {
    const liar = server({ ...hist, XLM: { [T.toString()]: 99_000_000_000_000n } });
    await expect(crossCheckedPrices(['XLM'], { fetch: both(server(hist), liar), servers, now: NOW })).rejects.toThrow(/disagree on the XLM price/);
  });

  it('refuses when they disagree on decimals', async () => {
    await expect(crossCheckedPrices(['XLM'], { fetch: both(server(hist), server(hist, { decimals: 7 })), servers, now: NOW })).rejects.toThrow(/decimals/);
  });

  it('refuses a stale price', async () => {
    await expect(crossCheckedPrices(['XLM'], { fetch: both(server(hist), server(hist)), servers, now: T + 3_600n })).rejects.toThrow(/minutes old/);
  });

  it('refuses when a server is unreachable', async () => {
    await expect(crossCheckedPrices(['XLM'], { fetch: both(server(hist), server(hist, { fail: true })), servers, now: NOW })).rejects.toBeInstanceOf(PriceError);
  });

  it('needs two different servers', async () => {
    await expect(crossCheckedPrices(['XLM'], { fetch: server(hist).fetchFn, servers: ['https://a.example/', 'https://a.example/'], now: NOW })).rejects.toThrow(/Two different/);
  });

  it('reports no price when neither server has one', async () => {
    const got = await crossCheckedPrices(['EURC'], { fetch: both(server(hist), server(hist)), servers, now: NOW });
    expect(got.get('EURC')).toBeUndefined();
  });
});
