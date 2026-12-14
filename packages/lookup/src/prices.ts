/**
 * Optional US dollar values for the amounts in a mainnet transaction, and a check of the exchange
 * rates it fixes, from two price oracles run by different operators: Reflector and RedStone.
 *
 * Nothing here runs unless the user asks for it (the page's button, the command's --prices). Then two
 * independent public Stellar RPC servers are asked to read each oracle contract (a read-only
 * simulation: nothing is signed or submitted), and a price counts only when both servers return the
 * same price for the same moment. The transaction itself is never sent: only which assets to price.
 *
 * Reflector is the first source: without its price there is no dollar value, as before. RedStone is
 * the second: when it has a fresh price too, the two must be within a tolerance or NO dollar value is
 * shown at all; when it has none, the value is shown and labelled as coming from one source.
 *
 * Only exact assets are priced: XLM, and USDC and EURC from Circle's issuing accounts. A token with
 * the same code from any other issuer is not priced, so a look-alike asset never gets a dollar value
 * and is never rate-checked. All arithmetic is on bigint; amounts and prices are never JavaScript numbers.
 */
import { Account, Address, Networks, Operation, StrKey, TransactionBuilder, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';
import { parseUnits } from '@stellaros/money';
import type { AssetView, Explanation } from '@stellaros/explainer';
import { CIRCLE_EURC, CIRCLE_USDC } from './assets.js';
import { host, MAINNET_SERVERS, type Fetch } from './rpc.js';

/** Reflector's oracle for centralised and decentralised exchange prices on mainnet; its base asset is USD. */
export const REFLECTOR_CEX_ORACLE = 'CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN';
/** RedStone's SEP-40 oracle on mainnet (Stellar docs, oracle providers); its base asset is USD. */
export const REDSTONE_ORACLE = 'CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF';

/** Two public mainnet RPC servers run by different operators (Stellar docs, RPC providers). Both allow browser requests. */
export const PRICE_SERVERS = MAINNET_SERVERS;

/** A price older than this is not used (Reflector updates every 5 minutes; RedStone's XLM and USDC every 5 to 10). */
export const MAX_PRICE_AGE_SECONDS = 30 * 60;
/**
 * How far apart the two servers' latest prices from one oracle may be stamped. An honest server
 * that is a few ledgers behind is at most one update behind (Reflector updates every 5 minutes,
 * RedStone every 5 to 10). Without this limit one server could answer with any price of the last
 * 30 minutes and the other would confirm it, because the older moment is the one compared.
 */
export const MAX_SERVER_LAG_SECONDS = 10 * 60;
/** A price stamped further in the future than this (by the clock of this machine) is not used. */
export const MAX_CLOCK_SKEW_SECONDS = 5 * 60;

/** The oracle's ticker for an asset, or undefined when it is not priced. */
export function tickerFor(a: AssetView): string | undefined {
  if (a.kind === 'native') return 'XLM';
  if (a.kind === 'classic' && a.code === 'USDC' && a.issuer === CIRCLE_USDC) return 'USDC';
  if (a.kind === 'classic' && a.code === 'EURC' && a.issuer === CIRCLE_EURC) return 'EURC';
  return undefined;
}

export interface Amount {
  /** Where the amount appears, e.g. "Operation 1: pays". */
  where: string;
  /** Exact decimal amount, as in the explanation. */
  amount: string;
  asset: AssetView;
  ticker: string | undefined;
}

const NATIVE: AssetView = { kind: 'native', code: 'XLM' };

/** Every amount in the explanation that has an asset, in order, priced or not. */
export function amountsIn(e: Explanation): Amount[] {
  const out: Amount[] = [];
  const add = (where: string, amount: unknown, asset: unknown) => {
    if (typeof amount !== 'string' || !asset || typeof asset !== 'object') return;
    const a = asset as AssetView;
    out.push({ where, amount, asset: a, ticker: tickerFor(a) });
  };
  for (const op of e.operations) {
    const f = op.fields;
    const n = `Operation ${op.index + 1}`;
    switch (op.type) {
      case 'createAccount':
        add(`${n}: starting balance`, f.startingBalance, NATIVE);
        break;
      case 'payment':
        add(`${n}: pays`, f.amount, f.asset);
        break;
      case 'pathPaymentStrictReceive':
        add(`${n}: spends at most`, f.sendMax, f.sendAsset);
        add(`${n}: delivers`, f.destAmount, f.destAsset);
        break;
      case 'pathPaymentStrictSend':
        add(`${n}: sends`, f.sendAmount, f.sendAsset);
        add(`${n}: delivers at least`, f.destMin, f.destAsset);
        break;
      case 'manageSellOffer':
      case 'createPassiveSellOffer':
        add(`${n}: offers to sell`, f.amount, f.selling);
        break;
      case 'manageBuyOffer':
        add(`${n}: offers to buy`, f.buyAmount, f.buying);
        break;
      case 'createClaimableBalance':
        add(`${n}: sets aside`, f.amount, f.asset);
        break;
      case 'clawback':
        add(`${n}: claws back`, f.amount, f.asset);
        break;
    }
  }
  add('Maximum fee', e.envelope.maxFee.xlm, NATIVE);
  return out;
}

/** The two assets of an operation that fixes or bounds an exchange rate: [given, received]. */
function rateAssets(op: Explanation['operations'][number]): [unknown, unknown] | undefined {
  const f = op.fields;
  switch (op.type) {
    case 'pathPaymentStrictReceive':
    case 'pathPaymentStrictSend':
      return [f.sendAsset, f.destAsset];
    case 'manageSellOffer':
    case 'createPassiveSellOffer':
    case 'manageBuyOffer':
      return [f.selling, f.buying];
    default:
      return undefined;
  }
}
const tickerOf = (asset: unknown) => (asset && typeof asset === 'object' ? tickerFor(asset as AssetView) : undefined);

/**
 * Every ticker to ask the oracles for: the priced assets of the amounts, and BOTH assets of every
 * operation that fixes an exchange rate. An offer states an amount of one asset only, so without
 * the second part the other side would have no price and the offer would not be rate-checked.
 */
export function tickersIn(e: Explanation): string[] {
  const out = new Set<string>();
  for (const a of amountsIn(e)) if (a.ticker) out.add(a.ticker);
  for (const op of e.operations) for (const asset of rateAssets(op) ?? []) {
    const t = tickerOf(asset);
    if (t) out.add(t);
  }
  return [...out];
}

/** A price as the oracle states it: `price / 10^decimals` US dollars per unit, at `timestamp` (Unix seconds). */
export interface Price {
  ticker: string;
  price: bigint;
  decimals: number;
  timestamp: bigint;
}

/** The value in US cents, rounded half up: amount × price / 10^decimals. */
export function usdCents(amount: string, p: Pick<Price, 'price' | 'decimals'>): bigint {
  const units = parseUnits(amount, 7); // classic amounts have 7 decimals
  const scale = 10n ** BigInt(7 + p.decimals - 2);
  return (units * p.price + scale / 2n) / scale;
}

/** "$1,234.56"; "under $0.01" for a positive value that rounds to zero cents. */
export function formatUsd(cents: bigint, nonZero = false): string {
  if (cents === 0n && nonZero) return 'under $0.01';
  const whole = (cents / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `$${whole}.${(cents % 100n).toString().padStart(2, '0')}`;
}

/** The oracle's price as a short decimal: "$0.1243" (4 significant decimals, truncated: display only). */
export function formatPrice(p: Pick<Price, 'price' | 'decimals'>): string {
  const ten4 = p.price / 10n ** BigInt(p.decimals - 4);
  const whole = (ten4 / 10_000n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `$${whole}.${(ten4 % 10_000n).toString().padStart(4, '0')}`;
}

// ---- reading an oracle --------------------------------------------------------------------------

/** One price oracle contract, and how it names an asset. */
export interface PriceSource {
  name: 'Reflector' | 'RedStone';
  contract: string;
  /** The contract's argument for a ticker (SEP-40 `Asset`), or undefined when the oracle does not list it. */
  asset(ticker: string): xdr.ScVal | undefined;
}

const other = (sym: string) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Other'), xdr.ScVal.scvSymbol(sym)]);
/** Reflector names assets by ticker. */
export const REFLECTOR: PriceSource = { name: 'Reflector', contract: REFLECTOR_CEX_ORACLE, asset: other };

/**
 * RedStone names assets by their Stellar Asset Contract on mainnet: XLM, and USDC and EURC from
 * Circle's issuing accounts (a test derives each of these from the asset itself).
 */
export const REDSTONE_TOKENS: Readonly<Record<string, string>> = {
  XLM: 'CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA',
  USDC: 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75',
  EURC: 'CDTKPWPLOURQA2SGTKTUQOWRCBZEORB4BWBOMJ3D3ZTQQSGE5F6JBQLV',
};
export const REDSTONE: PriceSource = {
  name: 'RedStone',
  contract: REDSTONE_ORACLE,
  asset: (t) => (Object.hasOwn(REDSTONE_TOKENS, t) ? xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Stellar'), new Address(REDSTONE_TOKENS[t]!).toScVal()]) : undefined),
};

/** Read-only simulations need a source account that is well formed; it never has to exist. */
const NOBODY = StrKey.encodeEd25519PublicKey(Buffer.alloc(32));
const u64 = (n: bigint) => nativeToScVal(n, { type: 'u64' });

/** The simulation request for one oracle function. Exported for tests. */
export function oracleCall(fn: 'decimals' | 'lastprice' | 'price', args: xdr.ScVal[] = [], contract: string = REFLECTOR_CEX_ORACLE): string {
  return new TransactionBuilder(new Account(NOBODY, '0'), { fee: '100', networkPassphrase: Networks.PUBLIC })
    .addOperation(Operation.invokeContractFunction({ contract, function: fn, args }))
    .setTimeout(0)
    .build()
    .toXDR();
}

export class PriceError extends Error {}

async function simulate(fetchFn: Fetch, server: string, txXdr: string, signal?: AbortSignal): Promise<xdr.ScVal> {
  let res;
  try {
    res = await fetchFn(server, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'simulateTransaction', params: { transaction: txXdr } }),
      ...(signal ? { signal } : {}),
    });
  } catch {
    throw new PriceError(`${host(server)} did not answer.`);
  }
  if (!res.ok) throw new PriceError(`${host(server)} answered with HTTP ${res.status}.`);
  const body = (await res.json().catch(() => undefined)) as { result?: { error?: string; results?: { xdr?: string }[] }; error?: unknown } | undefined;
  const out = body?.result?.results?.[0]?.xdr;
  if (!out || body?.error || body?.result?.error) throw new PriceError(`${host(server)} could not read the price oracle.`);
  try {
    return xdr.ScVal.fromXDR(out, 'base64');
  } catch {
    throw new PriceError(`${host(server)} returned something that is not a contract value.`);
  }
}

function toPrice(ticker: string, decimals: number, v: xdr.ScVal): Price | undefined {
  if ((v as unknown as { type?: string }).type === 'scvVoid') return undefined; // the oracle has no price
  let n: { price?: unknown; timestamp?: unknown } | undefined;
  try {
    n = scValToNative(v) as { price?: unknown; timestamp?: unknown };
  } catch {
    n = undefined;
  }
  if (typeof n?.price !== 'bigint' || typeof n.timestamp !== 'bigint' || n.price <= 0n) throw new PriceError('The price oracle returned a malformed price.');
  return { ticker, price: n.price, decimals, timestamp: n.timestamp };
}

async function decimalsAt(fetchFn: Fetch, server: string, src: PriceSource, signal?: AbortSignal): Promise<number> {
  let d: unknown;
  try {
    d = scValToNative(await simulate(fetchFn, server, oracleCall('decimals', [], src.contract), signal));
  } catch (err) {
    if (err instanceof PriceError) throw err;
  }
  if (typeof d !== 'number' || !Number.isInteger(d) || d < 4 || d > 30) throw new PriceError(`${host(server)} returned an unexpected number of decimals.`);
  return d;
}

interface ReadOpts {
  fetch: Fetch;
  servers?: readonly string[];
  /** Unix seconds. */
  now: bigint;
  signal?: AbortSignal;
}

function twoServers(opts: ReadOpts): [string, string] {
  const [a, b] = opts.servers ?? PRICE_SERVERS;
  if (!a || !b || a === b) throw new PriceError('Two different servers are needed.');
  return [a, b];
}

/** The oracle's decimals, which both servers must state alike. */
async function agreedDecimals(src: PriceSource, a: string, b: string, opts: ReadOpts): Promise<number> {
  const [da, db] = await Promise.all([decimalsAt(opts.fetch, a, src, opts.signal), decimalsAt(opts.fetch, b, src, opts.signal)]);
  if (da !== db) throw new PriceError(`The two servers disagree on ${src === REFLECTOR ? "the oracle's" : `${src.name}'s`} decimals (${host(a)}: ${da}, ${host(b)}: ${db}).`);
  return da;
}

/**
 * One ticker's latest price from one oracle, read from both servers; undefined when neither server
 * has one. When their latest timestamps differ (one is a few ledgers behind), the newer server is
 * asked for its price at the older timestamp and the two must match exactly. The two timestamps
 * may be at most MAX_SERVER_LAG_SECONDS apart: within that, the server that is behind (or says it
 * is) decides which of the oracle's real prices is used.
 */
async function agreedPrice(src: PriceSource, t: string, decimals: number, a: string, b: string, opts: ReadOpts): Promise<Price | undefined> {
  const { fetch: f, signal } = opts;
  const what = src === REFLECTOR ? t : `${src.name} ${t}`;
  const arg = src.asset(t);
  if (!arg) return undefined;
  const call = (fn: 'lastprice' | 'price', args: xdr.ScVal[]) => oracleCall(fn, args, src.contract);
  const [pa, pb] = await Promise.all([
    simulate(f, a, call('lastprice', [arg]), signal).then((v) => toPrice(t, decimals, v)),
    simulate(f, b, call('lastprice', [arg]), signal).then((v) => toPrice(t, decimals, v)),
  ]);
  if (!pa || !pb) {
    if (pa || pb) throw new PriceError(`Only one server has a price for ${what}.`);
    return undefined;
  }
  let [older, newer, newerServer] = pa.timestamp <= pb.timestamp ? [pa, pb, b] : [pb, pa, a];
  if (older.timestamp !== newer.timestamp) {
    const lag = newer.timestamp - older.timestamp;
    if (lag > BigInt(MAX_SERVER_LAG_SECONDS))
      throw new PriceError(`The two servers' latest ${what} prices are ${lag / 60n} minutes apart (${host(newerServer === a ? b : a)} is behind); more than ${MAX_SERVER_LAG_SECONDS / 60} minutes is not accepted.`);
    const then = toPrice(t, decimals, await simulate(f, newerServer, call('price', [arg, u64(older.timestamp)]), signal));
    if (!then) throw new PriceError(`The servers disagree on the ${what} price.`);
    newer = then;
  }
  if (older.price !== newer.price || older.timestamp !== newer.timestamp) throw new PriceError(`The two servers disagree on the ${what} price.`);
  if (opts.now - older.timestamp > BigInt(MAX_PRICE_AGE_SECONDS)) throw new PriceError(`The latest ${what} price is more than ${MAX_PRICE_AGE_SECONDS / 60} minutes old.`);
  if (older.timestamp - opts.now > BigInt(MAX_CLOCK_SKEW_SECONDS)) throw new PriceError(`The latest ${what} price is stamped in the future (${priceTime(older.timestamp)}).`);
  return older;
}

/**
 * The latest Reflector price of each ticker, read from both servers. A price is returned only when
 * both servers agree on it exactly. Throws PriceError when a server fails or the servers disagree;
 * never returns an unchecked price.
 */
export async function crossCheckedPrices(tickers: string[], opts: ReadOpts): Promise<Map<string, Price | undefined>> {
  const [a, b] = twoServers(opts);
  const decimals = await agreedDecimals(REFLECTOR, a, b, opts);
  const out = new Map<string, Price | undefined>();
  await Promise.all([...new Set(tickers)].map(async (t) => void out.set(t, await agreedPrice(REFLECTOR, t, decimals, a, b, opts))));
  return out;
}

/** The time of a price, as "2026-12-12 14:05 UTC". */
export const priceTime = (ts: bigint) => new Date(Number(ts) * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

// ---- two sources --------------------------------------------------------------------------------

/**
 * How far apart the two sources may be before no dollar value is shown, in basis points (1/100 of
 * a percent) of the Reflector price: 1% for XLM, 0.5% for USDC and EURC.
 *
 * Measured on mainnet on 2026-12-14 (RedStone against Reflector, about 100 minutes of history):
 * XLM at most 29 bp apart (median 10), USDC at most 8 (a steady offset), EURC at most 8.5. The two
 * are never stamped at the same second (Reflector every 300 s, RedStone every 5 to 10 minutes), so
 * XLM needs room for a few minutes of market movement; the limits are about three times (XLM) and
 * six times (the stablecoins) the largest difference seen in that calm window.
 */
export const SOURCE_TOLERANCE_BP: Readonly<Record<string, bigint>> = { XLM: 100n, USDC: 50n, EURC: 50n };

/** |second - first| as a share of first, in basis points, rounded down (display only). */
export function differenceBp(first: Pick<Price, 'price' | 'decimals'>, second: Pick<Price, 'price' | 'decimals'>): bigint {
  const a = first.price * 10n ** BigInt(second.decimals);
  const b = second.price * 10n ** BigInt(first.decimals);
  return ((a > b ? a - b : b - a) * 10_000n) / a;
}

/** True when the two prices are more than `toleranceBp` apart. Exact: no rounding before the comparison. */
export function sourcesDisagree(first: Pick<Price, 'price' | 'decimals'>, second: Pick<Price, 'price' | 'decimals'>, toleranceBp: bigint): boolean {
  const a = first.price * 10n ** BigInt(second.decimals);
  const b = second.price * 10n ** BigInt(first.decimals);
  return (a > b ? a - b : b - a) * 10_000n > toleranceBp * a;
}

export interface AssetPrice {
  ticker: string;
  /**
   *   two_sources       both oracles have a fresh price and they are within the tolerance
   *   one_source        Reflector has a price; RedStone could not be used (secondUnavailable says why)
   *   sources_disagree  both have a price and they are further apart than the tolerance
   *   no_price          Reflector has no price for it
   */
  status: 'two_sources' | 'one_source' | 'sources_disagree' | 'no_price';
  /** Reflector's price, when it has one. The only price dollar values and rate checks are computed from. */
  first?: Price;
  /** RedStone's price, when both servers agree on a fresh one. */
  second?: Price;
  /** Why RedStone's price could not be used, in a sentence. */
  secondUnavailable?: string;
  /** How far apart the two are, in basis points of the Reflector price, rounded down. */
  differenceBp?: bigint;
  toleranceBp: bigint;
}

export interface PriceReport {
  servers: readonly string[];
  assets: AssetPrice[];
  /** True when the sources disagree on any asset: then no dollar value is shown and no rate is checked. */
  disagree: boolean;
}

/** One ticker from RedStone: its agreed price, or the reason there is none. Never throws. */
async function secondPrices(tickers: string[], a: string, b: string, opts: ReadOpts): Promise<Map<string, { price: Price } | { unavailable: string }>> {
  const out = new Map<string, { price: Price } | { unavailable: string }>();
  const why = (err: unknown) => ({ unavailable: err instanceof PriceError ? err.message : 'RedStone could not be read.' });
  let decimals: number;
  try {
    decimals = await agreedDecimals(REDSTONE, a, b, opts);
  } catch (err) {
    for (const t of tickers) out.set(t, why(err));
    return out;
  }
  await Promise.all(
    tickers.map(async (t) => {
      try {
        const p = await agreedPrice(REDSTONE, t, decimals, a, b, opts);
        out.set(t, p ? { price: p } : { unavailable: `RedStone has no price for ${t}.` });
      } catch (err) {
        out.set(t, why(err));
      }
    }),
  );
  return out;
}

/**
 * Both sources for each ticker. Reflector is required as before (PriceError when it cannot be read
 * or the servers disagree on it); RedStone is read through the same two servers under the same
 * rule, and a failure there is recorded per asset, never hidden: the asset is then "one_source".
 */
export async function guardedPrices(tickers: string[], opts: ReadOpts): Promise<PriceReport> {
  const [a, b] = twoServers(opts);
  const unique = [...new Set(tickers)];
  const [first, second] = await Promise.all([crossCheckedPrices(unique, opts), secondPrices(unique, a, b, opts)]);
  const assets = unique.map((ticker): AssetPrice => {
    const toleranceBp = SOURCE_TOLERANCE_BP[ticker] ?? 50n;
    const p = first.get(ticker);
    if (!p) return { ticker, status: 'no_price', toleranceBp };
    const s = second.get(ticker)!;
    if ('unavailable' in s) return { ticker, status: 'one_source', first: p, secondUnavailable: s.unavailable, toleranceBp };
    return { ticker, status: sourcesDisagree(p, s.price, toleranceBp) ? 'sources_disagree' : 'two_sources', first: p, second: s.price, differenceBp: differenceBp(p, s.price), toleranceBp };
  });
  return { servers: [a, b], assets, disagree: assets.some((x) => x.status === 'sources_disagree') };
}

/** The price to compute with: Reflector's, and none at all once the sources disagree on any asset. */
export function priceFor(report: PriceReport, ticker: string | undefined): Price | undefined {
  if (report.disagree || !ticker) return undefined;
  return report.assets.find((x) => x.ticker === ticker)?.first;
}

/** "0.29%" from basis points. */
export const percent = (bp: bigint) => `${bp / 100n}.${(bp % 100n).toString().padStart(2, '0')}%`;

export interface ValueLine extends Amount {
  /** US cents, when a value is shown. */
  cents?: bigint;
  /** What to show next to the amount: "≈ $2,500.76", or why there is no value. */
  value: string;
}

/** Each amount of the transaction with its dollar value, or the reason it has none. */
export function valuesIn(e: Explanation, report: PriceReport): ValueLine[] {
  return amountsIn(e).map((a): ValueLine => {
    if (!a.ticker) return { ...a, value: 'not priced (only XLM and Circle USDC and EURC are priced)' };
    if (report.disagree) return { ...a, value: 'no value shown (the two price sources disagree)' };
    const p = priceFor(report, a.ticker);
    if (!p) return { ...a, value: 'no Reflector price' };
    const cents = usdCents(a.amount, p);
    const one = report.assets.find((x) => x.ticker === a.ticker)?.status === 'one_source' ? ' (one source only)' : '';
    return { ...a, cents, value: `${cents === 0n && /[1-9]/.test(a.amount) ? 'under $0.01' : `≈ ${formatUsd(cents)}`}${one}` };
  });
}

/** What was read, one sentence per asset, the same on the page and in the command. */
export function priceNotes(report: PriceReport): string[] {
  const at = (who: string, p: Price) => `${who} ${formatPrice(p)} at ${priceTime(p.timestamp)}`;
  const out: string[] = [];
  if (report.disagree) {
    const which = report.assets.filter((x) => x.status === 'sources_disagree').map((x) => x.ticker);
    out.push(`No US dollar values: the two price sources disagree on ${which.join(' and ')}, so none of their prices is used.`);
  }
  for (const x of report.assets) {
    if (x.status === 'no_price') out.push(`${x.ticker}: Reflector has no price.`);
    else if (x.status === 'one_source') out.push(`${x.ticker}: ${at('Reflector', x.first!)}. One source only, not cross-checked against a second: ${x.secondUnavailable}`);
    else if (x.status === 'two_sources') out.push(`${x.ticker}: ${at('Reflector', x.first!)}; ${at('RedStone', x.second!)}; ${percent(x.differenceBp!)} apart (limit ${percent(x.toleranceBp)}). The value uses Reflector's price.`);
    else out.push(`${x.ticker}: the two price sources disagree. ${at('Reflector', x.first!)}; ${at('RedStone', x.second!)}; ${percent(x.differenceBp!)} apart (limit ${percent(x.toleranceBp)}).`);
  }
  if (report.assets.length)
    out.push(
      `Read from the oracle contracts of Reflector (${REFLECTOR_CEX_ORACLE}) and RedStone (${REDSTONE_ORACLE}) through ${report.servers.map(host).join(' and ')}; a price counts only when both servers return the same one. These are estimates; what gets signed is the exact amounts.`,
    );
  return out;
}

// ---- the exchange-rate check --------------------------------------------------------------------

/** Giving up more than this share of the value, at oracle prices, is a caution. Exactly this much is not. */
export const WORSE_CAUTION_PERCENT = 5n;
/** Giving up more than this share is a danger. Exactly this much is a caution. */
export const WORSE_DANGER_PERCENT = 25n;
/** An offer that asks for more than this much above the market gets a note: it may never be taken. */
export const BETTER_NOTE_PERCENT = 5n;

/** The operations that fix or bound an exchange rate. */
const RATE_OPS = ['pathPaymentStrictReceive', 'pathPaymentStrictSend', 'manageSellOffer', 'createPassiveSellOffer', 'manageBuyOffer'];

export interface GuardFinding {
  severity: 'info' | 'caution' | 'danger';
  code: 'PRICE_WORSE_THAN_MARKET' | 'PRICE_BETTER_THAN_MARKET' | 'PRICE_CHECK_NOT_RUN';
  /** Zero-based operation index. */
  opIndex: number;
  text: string;
}

export interface PriceGuard {
  /** False when no rate was checked at all; `notRun` says why. */
  ran: boolean;
  notRun?: string;
  /** Operations (zero-based) whose rate was compared with the oracle rate. */
  compared: number[];
  /** Operations that fix a rate between assets of which at least one has no usable price. */
  notCompared: number[];
  /** Operations whose offer price could not be read as a fraction, so no rate was compared. Absent when there is none. */
  unreadable?: number[];
  findings: GuardFinding[];
}

/** A decimal string, plain or in exponent form ("0.25", "9e-8"), as an exact fraction of a power of ten. */
function decimalFraction(decimal: unknown): { n: bigint; d: bigint } | undefined {
  const m = typeof decimal === 'string' ? /^(\d{1,40})(?:\.(\d{1,40}))?(?:e([+-]?\d{1,2}))?$/i.exec(decimal) : null;
  if (!m) return undefined;
  const frac = m[2] ?? '';
  let n = BigInt(m[1]! + frac);
  let places = BigInt(frac.length) - BigInt(m[3] ?? '0');
  if (places < 0n) [n, places] = [n * 10n ** -places, 0n];
  return { n, d: 10n ** places };
}
/** The fraction as a plain decimal, never in exponent form: 9/10^8 is "0.00000009". */
function plainDecimal(x: { n: bigint; d: bigint }): string {
  const places = x.d.toString().length - 1;
  if (!places) return x.n.toString();
  const digits = x.n.toString().padStart(places + 1, '0');
  return `${digits.slice(0, -places)}.${digits.slice(-places)}`.replace(/\.?0+$/, '');
}

const INT32_MAX = 2_147_483_647n;
/** Half a unit in the 20th decimal place, as 1 / HALF_20TH. */
const HALF_20TH = 2n * 10n ** 20n;

/**
 * The exact price n/d of an offer, recovered from the decimal the Explainer shows.
 *
 * In the transaction a price is two 32-bit integers, n/d. The Explainer shows the SDK's decimal of
 * it, rounded to 20 places and in exponent form below 0.000001 ("9e-8"). Two different fractions
 * with denominators below 2^31 are more than 2^-62 (about 2e-19) apart, and the rounding moves the
 * decimal by at most 5e-21, so exactly one such fraction lies within the rounding of the decimal:
 * the price in the bytes, in lowest terms. It is one of the decimal's continued-fraction
 * convergents (Legendre: |x - n/d| < 1/(2d^2)), so those are tried in order. Undefined when the
 * text is not a decimal or no such fraction exists; a price of zero is not a price.
 */
export function offerPrice(decimal: unknown): { n: bigint; d: bigint } | undefined {
  const x = decimalFraction(decimal);
  if (!x || x.n === 0n) return undefined;
  let [h0, h1, k0, k1] = [0n, 1n, 1n, 0n];
  let [a, b] = [x.n, x.d];
  while (b !== 0n) {
    const q = a / b;
    [a, b] = [b, a - q * b];
    [h0, h1] = [h1, q * h1 + h0];
    [k0, k1] = [k1, q * k1 + k0];
    if (h1 > INT32_MAX || k1 > INT32_MAX) return undefined;
    const off = x.n * k1 - h1 * x.d;
    if (h1 > 0n && (off < 0n ? -off : off) * HALF_20TH <= x.d * k1) return { n: h1, d: k1 };
  }
  return undefined;
}
const units = (amount: unknown): bigint | undefined => {
  if (typeof amount !== 'string') return undefined;
  try {
    return parseUnits(amount, 7);
  } catch {
    return undefined;
  }
};
/** a / b as a decimal with 7 places, truncated (display only). */
function ratio(a: bigint, b: bigint): string {
  const x = (a * 10_000_000n) / b;
  return `${x / 10_000_000n}.${(x % 10_000_000n).toString().padStart(7, '0')}`.replace(/\.?0+$/, '') || '0';
}

/**
 * The severity for giving value `given` and receiving value `received`, both in the same unit.
 * "Worse" is the share of the value given that does not come back: (given - received) / given.
 */
export function rateSeverity(given: bigint, received: bigint): 'danger' | 'caution' | 'better' | 'none' {
  if (received * 100n < given * (100n - WORSE_DANGER_PERCENT)) return 'danger';
  if (received * 100n < given * (100n - WORSE_CAUTION_PERCENT)) return 'caution';
  if (received * 100n > given * (100n + BETTER_NOTE_PERCENT)) return 'better';
  return 'none';
}

/**
 * Compare each exchange rate the transaction fixes or bounds with the oracle rate. Pure: no network.
 *
 *   path payment, strict receive   sendMax spent for destAmount delivered (the worst case allowed)
 *   path payment, strict send      sendAmount sent for destMin delivered (the worst case allowed)
 *   sell offer, passive sell offer one unit sold for `price` units of the asset bought
 *   buy offer                      `price` units paid for one unit bought
 *
 * Both assets must be priced exactly (XLM, Circle USDC, Circle EURC) and have a Reflector price
 * in the report: ask for the tickers of `tickersIn`, which names both sides of every rate.
 * An offer's price is the exact n/d of the transaction (see `offerPrice`). Values are bigint
 * products; nothing is rounded before a threshold is tested.
 * Not run for a transaction already on the ledger (today's price says nothing about then), and
 * not run when the two price sources disagree: then every operation that fixes a rate gets a
 * caution (PRICE_CHECK_NOT_RUN), so a skipped check can never read as a pass.
 */
export function priceGuard(e: Explanation, report: PriceReport, opts: { recorded?: boolean } = {}): PriceGuard {
  const none = (notRun: string): PriceGuard => ({ ran: false, notRun, compared: [], notCompared: [], findings: [] });
  if (report.disagree) {
    // A skipped check must never look like a pass: each operation that fixes a rate gets a caution.
    const g = none('The exchange rates were not checked: the two price sources disagree.');
    if (!opts.recorded)
      for (const op of e.operations)
        if (RATE_OPS.includes(op.type))
          g.findings.push({ severity: 'caution', code: 'PRICE_CHECK_NOT_RUN', opIndex: op.index, text: 'This operation fixes an exchange rate, and the rate could not be checked: the two price sources disagree. Compare it with the market yourself before signing.' });
    return g;
  }
  if (opts.recorded) return none("The exchange rates were not checked: this transaction is already on the ledger, and today's prices say nothing about the market when it was recorded.");
  const guard: PriceGuard = { ran: true, compared: [], notCompared: [], findings: [] };
  for (const op of e.operations) {
    const f = op.fields;
    let giveAsset: unknown, getAsset: unknown;
    /** Quantities such that value given = give × price(giveAsset) and value received = get × price(getAsset). */
    let give: bigint | undefined, get: bigint | undefined;
    let offer: 'sell' | 'buy' | undefined;
    let price: { n: bigint; d: bigint } | undefined;
    switch (op.type) {
      case 'pathPaymentStrictReceive':
        [giveAsset, getAsset, give, get] = [f.sendAsset, f.destAsset, units(f.sendMax), units(f.destAmount)];
        break;
      case 'pathPaymentStrictSend':
        [giveAsset, getAsset, give, get] = [f.sendAsset, f.destAsset, units(f.sendAmount), units(f.destMin)];
        break;
      case 'manageSellOffer':
      case 'createPassiveSellOffer': {
        if (units(f.amount) === 0n) continue; // cancels an offer: no rate
        price = offerPrice(f.price);
        [giveAsset, getAsset, give, get, offer] = [f.selling, f.buying, price?.d, price?.n, 'sell'];
        break;
      }
      case 'manageBuyOffer': {
        if (units(f.buyAmount) === 0n) continue;
        price = offerPrice(f.price);
        [giveAsset, getAsset, give, get, offer] = [f.selling, f.buying, price?.n, price?.d, 'buy'];
        break;
      }
      default:
        continue;
    }
    const tGive = tickerOf(giveAsset);
    const tGet = tickerOf(getAsset);
    const pGive = priceFor(report, tGive);
    const pGet = priceFor(report, tGet);
    if (!tGive || !tGet || !pGive || !pGet || pGive.decimals !== pGet.decimals) {
      guard.notCompared.push(op.index);
      continue;
    }
    // Both assets have a price, so a rate that cannot be read is said, never passed over.
    if (give === undefined || get === undefined || give <= 0n || get < 0n) {
      (guard.unreadable ??= []).push(op.index);
      continue;
    }
    guard.compared.push(op.index);
    const given = give * pGive.price;
    const received = get * pGet.price;
    const severity = rateSeverity(given, received);
    // A bound better than the market on a path payment is no finding: the payment fails if it cannot be met.
    if (severity === 'none' || (severity === 'better' && !offer)) continue;
    const worse = severity !== 'better';
    // Rounded up, so a rate just beyond a threshold never prints as the threshold itself.
    const diff = worse ? given - received : received - given;
    const bp = (diff * 10_000n + given - 1n) / given;
    const by = worse && bp >= 10_000n && received > 0n ? 'more than 99.99%' : percent(bp);
    const oneSource = [tGive, tGet].filter((t) => report.assets.find((x) => x.ticker === t)?.status === 'one_source');
    const basis = ` This is an estimate: it compares with Reflector's oracle prices (${tGive} ${formatPrice(pGive)} at ${priceTime(pGive.timestamp)}, ${tGet} ${formatPrice(pGet)} at ${priceTime(pGet.timestamp)}${oneSource.length ? `; ${oneSource.join(' and ')} from one source only` : ''}), not with what the exchange offers now.`;
    let text: string;
    if (!offer) {
      const usd = (amount: unknown, p: Price) => {
        const cents = usdCents(amount as string, p);
        return cents === 0n && /[1-9]/.test(amount as string) ? 'under $0.01' : `about ${formatUsd(cents)}`;
      };
      text =
        op.type === 'pathPaymentStrictReceive'
          ? `Allows spending up to ${String(f.sendMax)} ${tGive} (${usd(f.sendMax, pGive)}) to deliver ${String(f.destAmount)} ${tGet} (${usd(f.destAmount, pGet)}): in the worst case allowed, ${by} worse than the market rate.`
          : `Sends ${String(f.sendAmount)} ${tGive} (${usd(f.sendAmount, pGive)}) and accepts as little as ${String(f.destMin)} ${tGet} (${usd(f.destMin, pGet)}) for it: in the worst case allowed, ${by} worse than the market rate.`;
    } else {
      const market = offer === 'sell' ? `${ratio(pGive.price, pGet.price)} ${tGet} for one ${tGive}` : `${ratio(pGet.price, pGive.price)} ${tGive} for one ${tGet}`;
      const shown = plainDecimal(decimalFraction(f.price)!); // the Explainer's decimal, without exponent form
      const what = offer === 'sell' ? `Offers to sell ${tGive} at ${shown} ${tGet} each` : `Offers to buy ${tGet} paying ${shown} ${tGive} each`;
      text = worse
        ? `${what}; the market rate is about ${market}. That is ${by} worse than the market for whoever signs.`
        : `${what}; the market rate is about ${market}. That is ${by} better than the market for whoever signs, so the offer may never be taken.`;
    }
    guard.findings.push({ severity: severity === 'better' ? 'info' : severity, code: worse ? 'PRICE_WORSE_THAN_MARKET' : 'PRICE_BETTER_THAN_MARKET', opIndex: op.index, text: text + basis });
  }
  return guard;
}

/** The lines under the dollar values about the exchange-rate check, the same on the page and in the command. */
export function guardNotes(guard: PriceGuard): string[] {
  if (!guard.ran) return [guard.notRun!];
  const ops = (list: number[]) => `${list.length === 1 ? 'operation' : 'operations'} ${list.map((i) => i + 1).join(', ')}`;
  const out: string[] = [];
  if (guard.compared.length && !guard.findings.length) out.push(`Exchange rate of ${ops(guard.compared)} compared with the oracle rate: within ${WORSE_CAUTION_PERCENT}% of it.`);
  if (guard.unreadable?.length) out.push(`The exchange rate of ${ops(guard.unreadable)} was NOT checked: its price could not be read. Compare it with the market yourself before signing.`);
  if (guard.notCompared.length) out.push(`The exchange rate of ${ops(guard.notCompared)} was not checked: both assets must be XLM, Circle USDC or Circle EURC with a Reflector price.`);
  return out;
}
