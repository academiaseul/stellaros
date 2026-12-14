/**
 * Fake RPC servers that hold the two price oracles' histories, for tests (which never use the
 * network). Each fake answers `simulateTransaction` for the Reflector and the RedStone contract.
 */
import { Address, Networks, TransactionBuilder, nativeToScVal, scValToNative, xdr } from '@stellar/stellar-sdk';
import { REDSTONE_ORACLE, REDSTONE_TOKENS, REFLECTOR_CEX_ORACLE } from '../src/prices.js';
import type { Fetch } from '../src/rpc.js';

/** ticker → timestamp → price */
export type History = Record<string, Record<string, bigint>>;

/** The contract call in a simulation request, read back from its bytes (on the public network). */
export function invoked(txXdr: string): { contract: string; fn: string; args: xdr.ScVal[] } {
  const tx = TransactionBuilder.fromXDR(txXdr, Networks.PUBLIC) as unknown as { networkPassphrase: string; operations: { func: { invokeContract: { contractAddress: unknown; functionName: unknown; args: xdr.ScVal[] } } }[] };
  if (tx.networkPassphrase !== Networks.PUBLIC) throw new Error('not a mainnet simulation');
  const c = tx.operations[0]!.func.invokeContract;
  return { contract: Address.fromScAddress(c.contractAddress as Parameters<typeof Address.fromScAddress>[0]).toString(), fn: String(c.functionName), args: c.args };
}

export interface OracleOpts {
  decimals?: number;
  /** The timestamp `lastprice` answers with. */
  latest?: bigint;
  /** The server does not answer at all. */
  fail?: boolean;
}

/**
 * One fake server. `history` is Reflector's; `redstone` is RedStone's (8 decimals unless said;
 * without it RedStone has no price for anything). `redstone.broken`: the contract cannot be read.
 */
export function oracleServer(history: History, opts: OracleOpts & { redstone?: OracleOpts & { history: History; broken?: boolean } } = {}) {
  const calls: string[] = [];
  /** `${source} ${function} ${ticker}` for each request, in order. */
  const asked: string[] = [];
  const priceData = (price: bigint, ts: bigint) =>
    xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('price'), val: nativeToScVal(price, { type: 'i128' }) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('timestamp'), val: nativeToScVal(ts, { type: 'u64' }) }),
    ]);
  const sacTicker = (sac: string) => Object.entries(REDSTONE_TOKENS).find(([, c]) => c === sac)?.[0] ?? '?';
  const answer = (txXdr: string): xdr.ScVal | undefined => {
    const call = invoked(txXdr);
    const red = call.contract === REDSTONE_ORACLE;
    if (!red && call.contract !== REFLECTOR_CEX_ORACLE) throw new Error(`unexpected contract ${call.contract}`);
    const o: OracleOpts = red ? (opts.redstone ?? {}) : opts;
    const args = call.args.map((a) => scValToNative(a));
    calls.push(call.fn);
    if (red && opts.redstone?.broken) return undefined;
    if (call.fn === 'decimals') {
      asked.push(`${red ? 'redstone' : 'reflector'} decimals`);
      return xdr.ScVal.scvU32(o.decimals ?? (red ? 8 : 14));
    }
    const [kind, name] = args[0] as [string, string];
    // Each oracle is asked in its own way: Reflector by ticker, RedStone by token contract.
    if (kind !== (red ? 'Stellar' : 'Other')) return xdr.ScVal.scvVoid();
    const ticker = red ? sacTicker(name) : name;
    asked.push(`${red ? 'redstone' : 'reflector'} ${call.fn} ${ticker}`);
    const h = (red ? opts.redstone?.history : history)?.[ticker] ?? {};
    const ts = call.fn === 'lastprice' ? (o.latest ?? Object.keys(h).map(BigInt).reduce((m, t) => (t > m ? t : m), 0n)) : (args[1] as bigint);
    const p = h[ts.toString()];
    return p === undefined ? xdr.ScVal.scvVoid() : priceData(p, ts);
  };
  const fetchFn: Fetch = async (_url, init) => {
    const body = JSON.parse(init.body) as { method: string; params: { transaction: string } };
    if (body.method !== 'simulateTransaction') throw new Error(`unexpected method ${body.method}`);
    // Parsed first, so `asked` also records what a server that is down was asked.
    const out = answer(body.params.transaction);
    if (opts.fail) throw new Error('offline');
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result: out ? { results: [{ xdr: out.toXDR('base64') }] } : { error: 'host invocation failed' } }) };
  };
  return { fetchFn, calls, asked };
}

export const SERVER_A = 'https://a.example/';
export const SERVER_B = 'https://b.example/';
export const FAKE_SERVERS = [SERVER_A, SERVER_B] as const;
/** Route each URL to its own fake server. */
export const both =
  (a: ReturnType<typeof oracleServer>, b: ReturnType<typeof oracleServer>): Fetch =>
  (url, init) =>
    url === SERVER_A ? a.fetchFn(url, init) : b.fetchFn(url, init);
