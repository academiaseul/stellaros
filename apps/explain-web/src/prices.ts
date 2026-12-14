/**
 * Optional US dollar values for the amounts in a mainnet transaction, from Reflector's price oracle.
 *
 * Nothing here runs unless the visitor asks for it. When they do, the page asks two independent public
 * Stellar RPC servers to read the oracle contract (a read-only simulation: nothing is signed or
 * submitted) and shows a value only when both servers return the same price for the same moment.
 * The transaction itself is never sent: only which assets to price.
 *
 * Only exact assets are priced: XLM, and USDC and EURC from Circle's issuing accounts. A token with
 * the same code from any other issuer is not priced, so a look-alike asset never gets a dollar value.
 * All arithmetic is on bigint; amounts and prices are never JavaScript numbers.
 */
import { Account, Networks, Operation, StrKey, TransactionBuilder, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';
import { parseUnits } from '@stellaros/money';
import type { AssetView, Explanation } from '@stellaros/explainer';
import { CIRCLE_EURC, CIRCLE_USDC, host, MAINNET_SERVERS, type Fetch } from '@stellaros/lookup';

// Circle's issuing accounts live in packages/lookup (assets.ts), which the account checks use too.
export { CIRCLE_EURC, CIRCLE_USDC, host, type Fetch };

/** Reflector's oracle for centralised and decentralised exchange prices on mainnet; its base asset is USD. */
export const REFLECTOR_CEX_ORACLE = 'CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN';

/** Two public mainnet RPC servers run by different operators (Stellar docs, RPC providers). Both allow browser requests. */
export const PRICE_SERVERS = MAINNET_SERVERS;

/** A price older than this is not shown (Reflector normally updates every 5 minutes). */
export const MAX_PRICE_AGE_SECONDS = 30 * 60;

/** The oracle's ticker for an asset, or undefined when this page does not price it. */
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

// ---- reading the oracle -------------------------------------------------------------------------

/** Read-only simulations need a source account that is well formed; it never has to exist. */
const NOBODY = StrKey.encodeEd25519PublicKey(Buffer.alloc(32));
const other = (sym: string) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Other'), xdr.ScVal.scvSymbol(sym)]);
const u64 = (n: bigint) => nativeToScVal(n, { type: 'u64' });

/** The simulation request for one oracle function. Exported for tests. */
export function oracleCall(fn: 'decimals' | 'lastprice' | 'price', args: xdr.ScVal[] = []): string {
  return new TransactionBuilder(new Account(NOBODY, '0'), { fee: '100', networkPassphrase: Networks.PUBLIC })
    .addOperation(Operation.invokeContractFunction({ contract: REFLECTOR_CEX_ORACLE, function: fn, args }))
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
  const n = scValToNative(v) as { price?: unknown; timestamp?: unknown };
  if (typeof n?.price !== 'bigint' || typeof n.timestamp !== 'bigint' || n.price <= 0n) throw new PriceError('The price oracle returned a malformed price.');
  return { ticker, price: n.price, decimals, timestamp: n.timestamp };
}

async function decimalsAt(fetchFn: Fetch, server: string, signal?: AbortSignal): Promise<number> {
  const d = scValToNative(await simulate(fetchFn, server, oracleCall('decimals'), signal));
  if (typeof d !== 'number' || !Number.isInteger(d) || d < 4 || d > 30) throw new PriceError(`${host(server)} returned an unexpected number of decimals.`);
  return d;
}

/**
 * The latest price of each ticker, read from both servers. A price is returned only when both
 * servers agree on it exactly: when their latest timestamps differ (one is a few ledgers behind),
 * the newer server is asked for its price at the older timestamp and the two must match.
 * Throws PriceError when a server fails or the servers disagree; never returns an unchecked price.
 */
export async function crossCheckedPrices(tickers: string[], opts: { fetch: Fetch; servers?: readonly string[]; now: bigint; signal?: AbortSignal }): Promise<Map<string, Price | undefined>> {
  const [a, b] = opts.servers ?? PRICE_SERVERS;
  if (!a || !b || a === b) throw new PriceError('Two different servers are needed.');
  const { fetch: f, signal } = opts;
  const [da, db] = await Promise.all([decimalsAt(f, a, signal), decimalsAt(f, b, signal)]);
  if (da !== db) throw new PriceError(`The two servers disagree on the oracle's decimals (${host(a)}: ${da}, ${host(b)}: ${db}).`);
  const out = new Map<string, Price | undefined>();
  await Promise.all(
    [...new Set(tickers)].map(async (t) => {
      const [pa, pb] = await Promise.all([
        simulate(f, a, oracleCall('lastprice', [other(t)]), signal).then((v) => toPrice(t, da, v)),
        simulate(f, b, oracleCall('lastprice', [other(t)]), signal).then((v) => toPrice(t, db, v)),
      ]);
      if (!pa || !pb) {
        if (pa || pb) throw new PriceError(`Only one server has a price for ${t}.`);
        out.set(t, undefined);
        return;
      }
      let [older, newer, newerServer] = pa.timestamp <= pb.timestamp ? [pa, pb, b] : [pb, pa, a];
      if (older.timestamp !== newer.timestamp) {
        const then = toPrice(t, da, await simulate(f, newerServer, oracleCall('price', [other(t), u64(older.timestamp)]), signal));
        if (!then) throw new PriceError(`The servers disagree on the ${t} price.`);
        newer = then;
      }
      if (older.price !== newer.price || older.timestamp !== newer.timestamp) throw new PriceError(`The two servers disagree on the ${t} price.`);
      if (opts.now - older.timestamp > BigInt(MAX_PRICE_AGE_SECONDS)) throw new PriceError(`The latest ${t} price is more than ${MAX_PRICE_AGE_SECONDS / 60} minutes old.`);
      out.set(t, older);
    }),
  );
  return out;
}

/** The time of a price, as "2026-12-12 14:05 UTC". */
export const priceTime = (ts: bigint) => new Date(Number(ts) * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

