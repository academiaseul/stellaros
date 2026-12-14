/**
 * The exchange-rate check: a rate the transaction fixes or bounds against the oracle rate.
 * Pure arithmetic on a price report; every threshold is tested at its exact boundary.
 */
import { describe, expect, it } from 'vitest';
import { Account, Asset, Keypair, Networks, Operation, TransactionBuilder, type xdr } from '@stellar/stellar-sdk';
import { explain } from '@stellaros/explainer';
import { CIRCLE_EURC, CIRCLE_USDC } from '../src/assets.js';
import { guardNotes, offerPrice, priceGuard, rateSeverity, tickersIn, type PriceReport } from '../src/prices.js';
import { verdictFor } from '../src/verdict.js';

const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const T = 1_797_275_400n;
const E14 = 10n ** 14n;
const USDC = new Asset('USDC', CIRCLE_USDC);
const EURC = new Asset('EURC', CIRCLE_EURC);
const FAKE_USDC = new Asset('USDC', kp(4).publicKey());
const XLM = Asset.native();

/** A report with these Reflector prices (in 1/10000 of a dollar). */
const report = (prices: Record<string, bigint>, status: 'two_sources' | 'one_source' = 'two_sources'): PriceReport => ({
  servers: ['https://a.example/', 'https://b.example/'],
  disagree: false,
  assets: Object.entries(prices).map(([ticker, p]) => ({ ticker, status, first: { ticker, price: (p * E14) / 10_000n, decimals: 14, timestamp: T }, toleranceBp: 100n })),
});
/** 1 USDC = $1, 1 XLM = $0.125: the market rate is 8 XLM for one USDC. */
const MARKET = report({ XLM: 1_250n, USDC: 10_000n });

const tx = (...ops: xdr.Operation[]) => {
  const b = new TransactionBuilder(new Account(kp(1).publicKey(), '1'), { fee: '100', networkPassphrase: Networks.PUBLIC });
  for (const op of ops) b.addOperation(op);
  return explain({ xdr: b.setTimebounds(0, 1_893_456_000).build().toXDR(), network: 'mainnet', context: { now: 1_797_275_600 } });
};
const strictSend = (sendAsset: Asset, sendAmount: string, destAsset: Asset, destMin: string) => Operation.pathPaymentStrictSend({ sendAsset, sendAmount, destination: kp(1).publicKey(), destAsset, destMin });
const strictReceive = (sendAsset: Asset, sendMax: string, destAsset: Asset, destAmount: string) => Operation.pathPaymentStrictReceive({ sendAsset, sendMax, destination: kp(1).publicKey(), destAsset, destAmount });
const sell = (selling: Asset, buying: Asset, price: string | { n: number; d: number }, amount = '100') => Operation.manageSellOffer({ selling, buying, amount, price });
const passive = (selling: Asset, buying: Asset, price: string) => Operation.createPassiveSellOffer({ selling, buying, amount: '100', price });
const buy = (selling: Asset, buying: Asset, price: string | { n: number; d: number }, buyAmount = '100') => Operation.manageBuyOffer({ selling, buying, buyAmount, price });

/** The severity of the one finding, or 'none'. */
const sev = (op: xdr.Operation, r: PriceReport = MARKET) => {
  const g = priceGuard(tx(op), r);
  expect(g.ran).toBe(true);
  expect(g.compared).toEqual([0]);
  expect(g.findings.length).toBeLessThanOrEqual(1);
  return g.findings[0] ? `${g.findings[0].severity} ${g.findings[0].code}` : 'none';
};
const CAUTION = 'caution PRICE_WORSE_THAN_MARKET';
const DANGER = 'danger PRICE_WORSE_THAN_MARKET';
const NOTE = 'info PRICE_BETTER_THAN_MARKET';

describe('the thresholds themselves', () => {
  it('more than 5% worse is a caution, more than 25% a danger; exactly 5% and 25% are not yet', () => {
    expect(rateSeverity(100n, 100n)).toBe('none');
    expect(rateSeverity(1000n, 950n)).toBe('none');
    expect(rateSeverity(1000n, 949n)).toBe('caution');
    expect(rateSeverity(1000n, 750n)).toBe('caution');
    expect(rateSeverity(1000n, 749n)).toBe('danger');
    expect(rateSeverity(1000n, 0n)).toBe('danger');
    expect(rateSeverity(1000n, 1050n)).toBe('none');
    expect(rateSeverity(1000n, 1051n)).toBe('better');
  });
  it('does not round: one part in 10^30 decides', () => {
    const big = 10n ** 30n;
    expect(rateSeverity(big, (big * 95n) / 100n)).toBe('none');
    expect(rateSeverity(big, (big * 95n) / 100n - 1n)).toBe('caution');
    expect(rateSeverity(big, (big * 75n) / 100n - 1n)).toBe('danger');
  });
});

describe('path payment, strict send: the amount sent against the least accepted', () => {
  it('USDC for XLM (fair: 8,000 XLM for 1,000 USDC)', () => {
    expect(sev(strictSend(USDC, '1000', XLM, '8000'))).toBe('none');
    expect(sev(strictSend(USDC, '1000', XLM, '7600'))).toBe('none'); // exactly 5% worse
    expect(sev(strictSend(USDC, '1000', XLM, '7599.9999999'))).toBe(CAUTION); // one stroop more
    expect(sev(strictSend(USDC, '1000', XLM, '6000'))).toBe(CAUTION); // exactly 25% worse
    expect(sev(strictSend(USDC, '1000', XLM, '5999.9999999'))).toBe(DANGER);
  });
  it('XLM for USDC (fair: 1,000 USDC for 8,000 XLM)', () => {
    expect(sev(strictSend(XLM, '8000', USDC, '950'))).toBe('none');
    expect(sev(strictSend(XLM, '8000', USDC, '949.9999999'))).toBe(CAUTION);
    expect(sev(strictSend(XLM, '8000', USDC, '750'))).toBe(CAUTION);
    expect(sev(strictSend(XLM, '8000', USDC, '749.9999999'))).toBe(DANGER);
  });
  it('a bound far better than the market is no warning and no note: the payment simply fails if it cannot be met', () => {
    expect(sev(strictSend(USDC, '1000', XLM, '80000'))).toBe('none');
  });
  it('says what is compared, with the oracle, the prices and their time, and that it is an estimate', () => {
    const f = priceGuard(tx(strictSend(USDC, '1000', XLM, '10')), MARKET).findings[0]!;
    expect(f).toMatchObject({ severity: 'danger', code: 'PRICE_WORSE_THAN_MARKET', opIndex: 0 });
    expect(f.text).toBe(
      "Sends 1000 USDC (about $1,000.00) and accepts as little as 10 XLM (about $1.25) for it: in the worst case allowed, 99.88% worse than the market rate. This is an estimate: it compares with Reflector's oracle prices (USDC $1.0000 at 2026-12-14 19:10 UTC, XLM $0.1250 at 2026-12-14 19:10 UTC), not with what the exchange offers now.",
    );
  });
});

describe('path payment, strict receive: the most that may be spent against the amount delivered', () => {
  it('USDC for XLM', () => {
    expect(sev(strictReceive(USDC, '1000', XLM, '8000'))).toBe('none');
    expect(sev(strictReceive(USDC, '1000', XLM, '7600'))).toBe('none'); // $950 for $1,000: exactly 5%
    expect(sev(strictReceive(USDC, '1000.0000001', XLM, '7600'))).toBe(CAUTION);
    expect(sev(strictReceive(USDC, '1000', XLM, '6000'))).toBe(CAUTION); // exactly 25%
    expect(sev(strictReceive(USDC, '1000.0000001', XLM, '6000'))).toBe(DANGER);
  });
  it('XLM for USDC', () => {
    expect(sev(strictReceive(XLM, '8000', USDC, '950'))).toBe('none');
    expect(sev(strictReceive(XLM, '8000.0000001', USDC, '950'))).toBe(CAUTION);
    expect(sev(strictReceive(XLM, '8000', USDC, '750'))).toBe(CAUTION);
    expect(sev(strictReceive(XLM, '8000.0000001', USDC, '750'))).toBe(DANGER);
  });
  it('a tight spending limit is no warning', () => {
    expect(sev(strictReceive(USDC, '1', XLM, '8000'))).toBe('none');
  });
  it('the text gives both sides in dollars', () => {
    expect(priceGuard(tx(strictReceive(USDC, '2000', XLM, '8000')), MARKET).findings[0]!.text).toMatch(/^Allows spending up to 2000 USDC \(about \$2,000\.00\) to deliver 8000 XLM \(about \$1,000\.00\): in the worst case allowed, 50\.00% worse than the market rate\. This is an estimate/);
  });
});

describe.each([
  ['sell offer', sell],
  ['passive sell offer', passive],
] as const)('%s: one unit sold for the price', (_name, offer) => {
  it('selling USDC for XLM (market: 8 XLM each)', () => {
    expect(sev(offer(USDC, XLM, '8'))).toBe('none');
    expect(sev(offer(USDC, XLM, '7.6'))).toBe('none'); // exactly 5% worse
    expect(sev(offer(USDC, XLM, '7.5999999'))).toBe(CAUTION);
    expect(sev(offer(USDC, XLM, '6'))).toBe(CAUTION); // exactly 25% worse
    expect(sev(offer(USDC, XLM, '5.9999999'))).toBe(DANGER);
    expect(sev(offer(USDC, XLM, '8.4'))).toBe('none'); // exactly 5% better
    expect(sev(offer(USDC, XLM, '8.4000001'))).toBe(NOTE);
  });
  it('selling XLM for USDC (market: 0.125 USDC each)', () => {
    expect(sev(offer(XLM, USDC, '0.125'))).toBe('none');
    expect(sev(offer(XLM, USDC, '0.11875'))).toBe('none');
    expect(sev(offer(XLM, USDC, '0.1187499'))).toBe(CAUTION);
    expect(sev(offer(XLM, USDC, '0.09375'))).toBe(CAUTION);
    expect(sev(offer(XLM, USDC, '0.0937499'))).toBe(DANGER);
    expect(sev(offer(XLM, USDC, '0.13125'))).toBe('none');
    expect(sev(offer(XLM, USDC, '0.1312501'))).toBe(NOTE);
  });
});

describe('sell offer: wording and odd prices', () => {
  it('a price far below the market is a danger, with the market rate beside it', () => {
    expect(priceGuard(tx(sell(USDC, XLM, '1')), MARKET).findings[0]!.text).toMatch(/^Offers to sell USDC at 1 XLM each; the market rate is about 8 XLM for one USDC\. That is 87\.50% worse than the market for whoever signs\. This is an estimate/);
  });
  it('a price far above the market is a note, not a warning: it may never be taken', () => {
    const g = priceGuard(tx(sell(USDC, XLM, '80')), MARKET);
    expect(g.findings[0]).toMatchObject({ severity: 'info', code: 'PRICE_BETTER_THAN_MARKET' });
    expect(g.findings[0]!.text).toMatch(/900\.00% better than the market for whoever signs, so the offer may never be taken\./);
    expect(verdictFor(tx(sell(USDC, XLM, '80')), { prices: g }).level).toBe('clear');
  });
  it('a price that is not a finite decimal (1/3) is still compared', () => {
    expect(sev(sell(USDC, XLM, { n: 1, d: 3 }))).toBe(DANGER);
    expect(sev(sell(USDC, XLM, { n: 8, d: 1 }))).toBe('none');
  });
  it('cancelling an offer (amount 0) fixes no rate', () => {
    const g = priceGuard(tx(Operation.manageSellOffer({ selling: USDC, buying: XLM, amount: '0', price: '0.0000001', offerId: '77' })), MARKET);
    expect(g).toMatchObject({ ran: true, compared: [], notCompared: [], findings: [] });
  });
});

describe('buy offer: the price paid for one unit bought', () => {
  // The share of value lost is (paid - got) / paid, so the boundaries are set by the oracle prices here.
  const got = (bought: bigint) => report({ XLM: bought, USDC: 10_000n }); // buying XLM, paying USDC at 1 USDC each
  it('buying XLM with USDC', () => {
    expect(sev(buy(USDC, XLM, '1'), got(10_000n))).toBe('none');
    expect(sev(buy(USDC, XLM, '1'), got(9_500n))).toBe('none'); // exactly 5% worse
    expect(sev(buy(USDC, XLM, '1.0000001'), got(9_500n))).toBe(CAUTION);
    expect(sev(buy(USDC, XLM, '1'), got(7_500n))).toBe(CAUTION); // exactly 25% worse
    expect(sev(buy(USDC, XLM, '1.0000001'), got(7_500n))).toBe(DANGER);
    expect(sev(buy(USDC, XLM, '1'), got(10_500n))).toBe('none'); // exactly 5% better
    expect(sev(buy(USDC, XLM, { n: 9_999_999, d: 10_000_000 }), got(10_500n))).toBe(NOTE);
  });
  it('buying USDC with XLM', () => {
    const paid = (usdc: bigint) => report({ XLM: 10_000n, USDC: usdc });
    expect(sev(buy(XLM, USDC, '1'), paid(9_500n))).toBe('none');
    expect(sev(buy(XLM, USDC, '1.0000001'), paid(9_500n))).toBe(CAUTION);
    expect(sev(buy(XLM, USDC, '1'), paid(7_500n))).toBe(CAUTION);
    expect(sev(buy(XLM, USDC, '1.0000001'), paid(7_500n))).toBe(DANGER);
    expect(sev(buy(XLM, USDC, { n: 9_999_999, d: 10_000_000 }), paid(10_500n))).toBe(NOTE);
  });
  it('wording', () => {
    expect(priceGuard(tx(buy(USDC, XLM, '1')), MARKET).findings[0]!.text).toMatch(/^Offers to buy XLM paying 1 USDC each; the market rate is about 0\.125 USDC for one XLM\. That is 87\.50% worse than the market for whoever signs\./);
    expect(priceGuard(tx(buy(USDC, XLM, '0.01')), MARKET).findings[0]!.text).toMatch(/1150\.00% better than the market for whoever signs, so the offer may never be taken\./);
  });
});

describe('what is never checked', () => {
  it('a look-alike USDC is never compared, however bad the rate looks', () => {
    for (const op of [strictSend(FAKE_USDC, '1000', XLM, '0.0000001'), strictReceive(XLM, '1000000', FAKE_USDC, '1'), sell(FAKE_USDC, XLM, '0.0000001'), buy(XLM, FAKE_USDC, '1000000')]) {
      const g = priceGuard(tx(op), MARKET);
      expect(g).toMatchObject({ ran: true, compared: [], notCompared: [0], findings: [] });
      expect(guardNotes(g)).toEqual(['The exchange rate of operation 1 was not checked: both assets must be XLM, Circle USDC or Circle EURC with a Reflector price.']);
    }
  });
  it('an asset without a Reflector price is not compared', () => {
    const g = priceGuard(tx(strictSend(EURC, '1000', XLM, '1')), MARKET);
    expect(g).toMatchObject({ compared: [], notCompared: [0], findings: [] });
  });
  it('a caution, not silence, when the two price sources disagree', () => {
    const g = priceGuard(tx(strictSend(USDC, '1000', XLM, '10')), { ...MARKET, disagree: true });
    expect(g).toMatchObject({ ran: false, notRun: 'The exchange rates were not checked: the two price sources disagree.', compared: [], notCompared: [] });
    expect(g.findings).toEqual([{ severity: 'caution', code: 'PRICE_CHECK_NOT_RUN', opIndex: 0, text: expect.stringMatching(/could not be checked: the two price sources disagree/) }]);
    expect(verdictFor(tx(strictSend(USDC, '1000', XLM, '10')), { prices: g }).level).not.toBe('clear');
  });
  it('no caution on disagreement when no operation fixes a rate, or for a recorded transaction', () => {
    expect(priceGuard(tx(strictSend(USDC, '1000', XLM, '10')), { ...MARKET, disagree: true }, { recorded: true }).findings).toEqual([]);
  });
  it('nothing for a transaction already on the ledger: today\'s price is not the price then', () => {
    const g = priceGuard(tx(strictSend(USDC, '1000', XLM, '10')), MARKET, { recorded: true });
    expect(g.ran).toBe(false);
    expect(g.notRun).toMatch(/already on the ledger/);
  });
  it('plain payments fix no rate', () => {
    expect(priceGuard(tx(Operation.payment({ destination: kp(2).publicKey(), asset: USDC, amount: '5' })), MARKET)).toMatchObject({ ran: true, compared: [], notCompared: [], findings: [] });
  });
});

describe('other details', () => {
  it('EURC against USDC, and each operation gets its own finding', () => {
    const r = report({ USDC: 10_000n, EURC: 12_500n });
    const g = priceGuard(tx(strictSend(EURC, '100', USDC, '125'), strictSend(EURC, '100', USDC, '100'), strictSend(EURC, '100', USDC, '50')), r);
    expect(g.compared).toEqual([0, 1, 2]);
    expect(g.findings.map((f) => [f.opIndex, f.severity])).toEqual([
      [1, 'caution'],
      [2, 'danger'],
    ]);
  });
  it('says so when a price in the comparison comes from one source only', () => {
    expect(priceGuard(tx(sell(USDC, XLM, '1')), report({ XLM: 1_250n, USDC: 10_000n }, 'one_source')).findings[0]!.text).toContain('; USDC and XLM from one source only)');
  });
  it('a fair rate is reported as compared and within 5%', () => {
    expect(guardNotes(priceGuard(tx(strictSend(USDC, '1000', XLM, '7900')), MARKET))).toEqual(['Exchange rate of operation 1 compared with the oracle rate: within 5% of it.']);
  });
});

describe('the verdict (the one function)', () => {
  const fair = tx(strictSend(USDC, '1000', XLM, '7900'));
  const poor = tx(strictSend(USDC, '1000', XLM, '7000'));
  const awful = tx(strictSend(USDC, '1000', XLM, '10'));
  it('without prices nothing changes', () => {
    for (const e of [fair, poor, awful]) expect(verdictFor(e)).toMatchObject({ level: 'clear', reasons: [] });
  });
  it('a fair rate stays clear, with the same sentence as without prices', () => {
    expect(verdictFor(fair, { prices: priceGuard(fair, MARKET) })).toEqual(verdictFor(fair));
  });
  it('more than 5% worse: review', () => {
    const v = verdictFor(poor, { prices: priceGuard(poor, MARKET) });
    expect(v.level).toBe('review');
    expect(v.text).toBe('Fully explained, with points to check.');
    expect(v.reasons).toHaveLength(1);
    expect(v.reasons[0]).toMatchObject({ severity: 'caution', code: 'PRICE_WORSE_THAN_MARKET', opIndex: 0 });
  });
  it('more than 25% worse: block, and the sentence says where the warning is listed', () => {
    const v = verdictFor(awful, { prices: priceGuard(awful, MARKET) });
    expect(v.level).toBe('block');
    expect(v.text).toBe('1 serious warning, from the price check: read it before signing.');
    expect(v.reasons[0]).toMatchObject({ severity: 'danger', code: 'PRICE_WORSE_THAN_MARKET', opIndex: 0 });
    // The Explainer's own warnings are not touched: the finding is listed with the dollar values.
    expect(v.warnings).toEqual(awful.warnings);
  });
  it('counts price findings next to the other serious warnings', () => {
    const e = tx(strictSend(USDC, '1000', XLM, '10'), Operation.accountMerge({ destination: kp(2).publicKey() }));
    const v = verdictFor(e, { prices: priceGuard(e, MARKET) });
    expect(v.level).toBe('block');
    expect(v.text).toBe('2 serious warnings (1 from the price check): read them before signing.');
  });
  it('sources that disagree add a caution: the skipped check never reads as a pass', () => {
    const g = priceGuard(awful, { ...MARKET, disagree: true });
    const v = verdictFor(awful, { prices: g });
    expect(v.level).not.toBe('clear');
    expect(v.reasons.map((r) => r.code)).toContain('PRICE_CHECK_NOT_RUN');
  });
});

describe('an offer price is the exact n/d of the transaction, not its rounded decimal', () => {
  it('recovers n/d from the decimal the Explainer shows, also in exponent form', () => {
    expect(offerPrice('8')).toEqual({ n: 8n, d: 1n });
    expect(offerPrice('0.125')).toEqual({ n: 1n, d: 8n });
    expect(offerPrice('0.33333333333333333333')).toEqual({ n: 1n, d: 3n });
    expect(offerPrice('0.16666666666666666667')).toEqual({ n: 1n, d: 6n });
    expect(offerPrice('10.66666666666666666667')).toEqual({ n: 32n, d: 3n });
    expect(offerPrice('1e-7')).toEqual({ n: 1n, d: 10_000_000n });
    expect(offerPrice('9e-8')).toEqual({ n: 9n, d: 100_000_000n });
    expect(offerPrice('4.6566128752e-10')).toEqual({ n: 1n, d: 2_147_483_647n });
    expect(offerPrice('2147483647')).toEqual({ n: 2_147_483_647n, d: 1n });
    expect(offerPrice('1.5E+1')).toEqual({ n: 15n, d: 1n });
  });
  it('gives nothing for what is not a price', () => {
    for (const bad of ['', 'abc', '-1', '1.', '.5', '1e', '0', '0.000', 'NaN', 'Infinity', '1e400', '4294967296', '0.00000000000000000001', 5, undefined]) expect(offerPrice(bad), String(bad)).toBeUndefined();
  });
  it('round trip through real transaction bytes: 400 prices, small, large and awkward', () => {
    // A fixed pseudo-random sequence (no Math.random): the same prices on every run.
    let seed = 20261214n;
    const next = (max: bigint) => ((seed = (seed * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n) >> 16n) % max + 1n;
    const pairs: [bigint, bigint][] = [[1n, 2_147_483_647n], [2_147_483_647n, 1n], [2_147_483_646n, 2_147_483_647n], [2_147_483_647n, 2_147_483_646n], [1n, 10_000_001n], [9n, 100_000_000n]];
    while (pairs.length < 400) pairs.push(pairs.length % 2 ? [next(2_147_483_647n), next(2_147_483_647n)] : [next(5_000n), next(2_147_483_647n)]);
    for (let i = 0; i < pairs.length; i += 100) {
      const e = tx(...pairs.slice(i, i + 100).map(([n, d]) => sell(USDC, XLM, { n: Number(n), d: Number(d) })));
      e.operations.forEach((op, j) => {
        const [n, d] = pairs[i + j]!;
        const got = offerPrice(op.fields.price);
        expect(got, `${n}/${d} shown as ${String(op.fields.price)}`).toBeDefined();
        expect(got!.n * d).toBe(n * got!.d); // the same fraction, exactly
      });
    }
  });
  it('a sell offer priced at or below 0.0000001 is compared, and is a danger (it was passed over as "not checked")', () => {
    for (const price of ['0.00000009', '0.0000001', { n: 1, d: 10_000_000 }, { n: 1, d: 10_000_001 }, { n: 1, d: 2_147_483_647 }, { n: 9, d: 100_000_000 }]) {
      const e = tx(sell(USDC, XLM, price, '1000000'));
      const g = priceGuard(e, MARKET);
      expect(g, JSON.stringify(price)).toMatchObject({ ran: true, compared: [0], notCompared: [], findings: [{ severity: 'danger', code: 'PRICE_WORSE_THAN_MARKET' }] });
      expect(verdictFor(e, { prices: g }).level).toBe('block');
    }
    expect(sev(passive(USDC, XLM, '0.00000009'))).toBe(DANGER);
    expect(priceGuard(tx(sell(USDC, XLM, '0.00000009')), MARKET).findings[0]!.text).toMatch(/^Offers to sell USDC at 0\.00000009 XLM each; the market rate is about 8 XLM for one USDC\. That is more than 99\.99% worse than the market for whoever signs\./);
  });
  it('a buy offer priced that low keeps its "better than market" note', () => {
    expect(sev(buy(USDC, XLM, { n: 1, d: 2_147_483_647 }))).toBe(NOTE);
  });
  it('exactly 25% and exactly 5% stay on the mild side when n/d has no finite decimal', () => {
    // Buy XLM paying USDC at 1/6 (market 1/8): exactly 25% worse. The decimal 0.1666…67 is a hair above.
    const g = priceGuard(tx(buy(USDC, XLM, { n: 1, d: 6 })), MARKET);
    expect(g.findings[0]).toMatchObject({ severity: 'caution' });
    expect(g.findings[0]!.text).toContain('paying 0.16666666666666666667 USDC each');
    expect(g.findings[0]!.text).toContain('That is 25.00% worse');
    expect(sev(buy(USDC, XLM, { n: 1, d: 5 }))).toBe(DANGER); // really beyond 25%
    // Buy USDC paying XLM at 32/3 (market 8): exactly 25% worse.
    expect(sev(buy(XLM, USDC, { n: 32, d: 3 }))).toBe(CAUTION);
    // Sell XLM for USDC at 1/3 with XLM at 100 and USDC at 285: exactly 5% worse.
    expect(sev(sell(XLM, USDC, { n: 1, d: 3 }), report({ XLM: 100n, USDC: 285n }))).toBe('none');
    expect(sev(sell(XLM, USDC, { n: 1, d: 3 }), report({ XLM: 101n, USDC: 285n }))).toBe(CAUTION);
  });
  it('a price that cannot be read on two priced assets is said, with its own line, never passed over', () => {
    const e = tx(sell(USDC, XLM, '1'));
    (e.operations[0]!.fields as Record<string, unknown>).price = 'one';
    const g = priceGuard(e, MARKET);
    expect(g).toEqual({ ran: true, compared: [], notCompared: [], unreadable: [0], findings: [] });
    expect(guardNotes(g)).toEqual(['The exchange rate of operation 1 was NOT checked: its price could not be read. Compare it with the market yourself before signing.']);
    expect('unreadable' in priceGuard(tx(sell(USDC, XLM, '1')), MARKET)).toBe(false);
  });
});

describe('the figures in a finding do not contradict the finding', () => {
  it('a rate just beyond a threshold never prints as the threshold: the percentage is rounded up', () => {
    const danger = priceGuard(tx(strictReceive(XLM, '8000', USDC, '749.9999999')), MARKET).findings[0]!;
    expect(danger.severity).toBe('danger');
    expect(danger.text).toContain('25.01% worse');
    const caution = priceGuard(tx(strictReceive(USDC, '1000.0001', XLM, '7600')), MARKET).findings[0]!;
    expect(caution.severity).toBe('caution');
    expect(caution.text).toContain('5.01% worse');
    const note = priceGuard(tx(sell(USDC, XLM, '8.4000001')), MARKET).findings[0]!;
    expect(note.text).toContain('5.01% better');
    // Exactly 25% is a caution and prints as exactly that.
    expect(priceGuard(tx(strictSend(USDC, '1000', XLM, '6000')), MARKET).findings[0]!.text).toContain('25.00% worse');
    // Something still comes back, so it is never printed as 100%.
    expect(priceGuard(tx(strictSend(USDC, '1000', XLM, '0.0000001')), MARKET).findings[0]!.text).toContain('more than 99.99% worse');
  });
  it('an amount that is not zero is never shown as $0.00', () => {
    const t = priceGuard(tx(strictSend(USDC, '1000', EURC, '0.0000001')), report({ USDC: 10_000n, EURC: 11_000n })).findings[0]!.text;
    expect(t).toContain('accepts as little as 0.0000001 EURC (under $0.01) for it');
    expect(t).not.toContain('$0.00');
    expect(priceGuard(tx(strictReceive(USDC, '1000', XLM, '0.0000001')), MARKET).findings[0]!.text).toContain('to deliver 0.0000001 XLM (under $0.01)');
  });
});

describe('which prices to ask for', () => {
  it('both assets of an offer, though only one of them has an amount', () => {
    expect(tickersIn(tx(sell(USDC, EURC, '0.01'))).sort()).toEqual(['EURC', 'USDC', 'XLM']);
    expect(tickersIn(tx(buy(USDC, EURC, '3'))).sort()).toEqual(['EURC', 'USDC', 'XLM']);
    expect(tickersIn(tx(passive(EURC, USDC, '3'))).sort()).toEqual(['EURC', 'USDC', 'XLM']);
    expect(tickersIn(tx(strictSend(USDC, '1', EURC, '1'))).sort()).toEqual(['EURC', 'USDC', 'XLM']);
  });
  it('never a look-alike, and XLM always (the fee)', () => {
    expect(tickersIn(tx(sell(FAKE_USDC, EURC, '1')))).toEqual(['XLM', 'EURC']);
    expect(tickersIn(tx(Operation.payment({ destination: kp(2).publicKey(), asset: FAKE_USDC, amount: '5' })))).toEqual(['XLM']);
  });
});
