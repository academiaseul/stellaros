/**
 * Explain a transaction by its hash (Stellar Hacks: Full Orbit, December 2026).
 *
 * When the visitor pastes a 64-character transaction hash and clicks Explain, the page asks two
 * independent public RPC servers for that transaction. It is explained only when:
 *   1. both servers return it, with the same bytes, the same result and the same ledger; and
 *   2. the hash of the bytes they returned, computed here for the chosen network, is the hash the
 *      visitor asked for (or, for a fee-bump, the hash of the transaction it wraps).
 * So two servers that agreed on the wrong bytes would still be caught by step 2, and a single
 * server cannot make the page show a different result or ledger without the other noticing.
 *
 * The servers see the visitor's IP address and the hash, nothing else. RPC servers keep about
 * seven days of history; an older transaction is reported as not found, never guessed.
 */
import { FeeBumpTransaction, Networks, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import type { NetworkName, Warning } from '@stellaros/explainer';
import { host, PRICE_SERVERS, type Fetch } from './prices.js';

/** Two public RPC servers per network, run by different operators. All of them allow browser requests. */
export const TX_SERVERS: Record<'mainnet' | 'testnet', readonly [string, string]> = {
  mainnet: PRICE_SERVERS,
  testnet: ['https://soroban-testnet.stellar.org', 'https://soroban-rpc.testnet.stellar.gateway.fm'],
};

const PASSPHRASE: Record<'mainnet' | 'testnet', string> = { mainnet: Networks.PUBLIC, testnet: Networks.TESTNET };

/** A transaction hash: 64 hexadecimal characters (an optional 0x is accepted). Returns it in lower case, or undefined. */
export function asTxHash(text: string): string | undefined {
  const t = text.trim().replace(/^0x/i, '');
  return /^[0-9a-fA-F]{64}$/.test(t) ? t.toLowerCase() : undefined;
}

export class LookupError extends Error {}

/** A transaction as the ledger recorded it. */
export interface OnLedger {
  hash: string;
  network: 'mainnet' | 'testnet';
  status: 'SUCCESS' | 'FAILED';
  /** The transaction's result code, e.g. "txSuccess" or "txFailed". */
  resultCode: string;
  ledger: number;
  /** Unix seconds when the ledger closed. */
  closedAt: number;
  envelopeXdr: string;
  /** "fee-bump inner" when the hash asked for is the wrapped transaction's, not the fee-bump's own. */
  matched: 'transaction' | 'fee-bump inner';
  servers: readonly [string, string];
}

type Raw = { status: 'SUCCESS' | 'FAILED'; envelopeXdr: string; resultXdr: string; ledger: number; createdAt: number } | 'NOT_FOUND';

export async function rpc(fetchFn: Fetch, server: string, method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
  let res;
  try {
    res = await fetchFn(server, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      ...(signal ? { signal } : {}),
    });
  } catch {
    throw new LookupError(`${host(server)} did not answer.`);
  }
  if (!res.ok) throw new LookupError(`${host(server)} answered with HTTP ${res.status}.`);
  const body = (await res.json().catch(() => undefined)) as { result?: Record<string, unknown>; error?: unknown } | undefined;
  if (!body || body.error || !body.result || typeof body.result !== 'object') throw new LookupError(`${host(server)} returned an error.`);
  return body.result;
}

async function getTransaction(fetchFn: Fetch, server: string, hash: string, signal?: AbortSignal): Promise<Raw> {
  const r = await rpc(fetchFn, server, 'getTransaction', { hash }, signal);
  if (r.status === 'NOT_FOUND') return 'NOT_FOUND';
  const { status, envelopeXdr, resultXdr, ledger, createdAt } = r;
  const at = typeof createdAt === 'string' ? Number(createdAt) : createdAt;
  if ((status !== 'SUCCESS' && status !== 'FAILED') || typeof envelopeXdr !== 'string' || typeof resultXdr !== 'string' || typeof ledger !== 'number' || typeof at !== 'number' || !Number.isSafeInteger(at))
    throw new LookupError(`${host(server)} returned an incomplete transaction.`);
  return { status, envelopeXdr, resultXdr, ledger, createdAt: at };
}

/**
 * Which hash of these bytes the visitor asked for, computed here for the network. Throws when
 * neither matches: the servers returned something other than the transaction asked for.
 */
export function matchHash(envelopeXdr: string, network: 'mainnet' | 'testnet', hash: string): OnLedger['matched'] {
  let tx;
  try {
    tx = TransactionBuilder.fromXDR(envelopeXdr, PASSPHRASE[network]);
  } catch {
    throw new LookupError('The servers returned bytes that are not a Stellar transaction.');
  }
  const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
  if (hex(tx.hash()) === hash) return 'transaction';
  if (tx instanceof FeeBumpTransaction && hex(tx.innerTransaction.hash()) === hash) return 'fee-bump inner';
  throw new LookupError('The bytes both servers returned do not have the hash you asked for. Nothing is explained.');
}

/** The result code of a TransactionResult, e.g. "txSuccess" (display only). */
export function resultCode(resultXdr: string): string {
  try {
    const r = xdr.TransactionResult.fromXDR(resultXdr, 'base64') as unknown as { result?: { type?: string; switch?: () => { name?: string } } };
    const res = r.result;
    return res?.type ?? res?.switch?.().name ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * The transaction with this hash, read from both servers and checked as described at the top.
 * Throws LookupError when a server fails, the servers disagree, it is not found, or the hash does not match.
 */
export async function crossCheckedTransaction(
  hash: string,
  network: 'mainnet' | 'testnet',
  opts: { fetch: Fetch; servers?: readonly [string, string]; signal?: AbortSignal },
): Promise<OnLedger> {
  const servers = opts.servers ?? TX_SERVERS[network];
  const [a, b] = servers;
  if (a === b) throw new LookupError('Two different servers are needed.');
  const [ra, rb] = await Promise.all([getTransaction(opts.fetch, a, hash, opts.signal), getTransaction(opts.fetch, b, hash, opts.signal)]);
  if (ra === 'NOT_FOUND' && rb === 'NOT_FOUND')
    throw new LookupError(`Neither server has this transaction on ${network}. Public servers keep about the last 7 days; for an older transaction, or one on the other network, paste its XDR instead or switch the network.`);
  if (ra === 'NOT_FOUND' || rb === 'NOT_FOUND') throw new LookupError(`Only ${host(ra === 'NOT_FOUND' ? b : a)} has this transaction. The servers disagree, so nothing is explained. Try again in a minute.`);
  if (ra.envelopeXdr !== rb.envelopeXdr) throw new LookupError('The two servers returned different transaction bytes for this hash. Nothing is explained.');
  if (ra.status !== rb.status || ra.resultXdr !== rb.resultXdr) throw new LookupError('The two servers disagree on the result of this transaction. Nothing is explained.');
  if (ra.ledger !== rb.ledger || ra.createdAt !== rb.createdAt) throw new LookupError('The two servers disagree on when this transaction was recorded. Nothing is explained.');
  const matched = matchHash(ra.envelopeXdr, network, hash);
  return { hash, network, status: ra.status, resultCode: resultCode(ra.resultXdr), ledger: ra.ledger, closedAt: ra.createdAt, envelopeXdr: ra.envelopeXdr, matched, servers };
}

/**
 * The hash of a recent transaction on the network, for the "try a recent transaction" button.
 * Only the hash is taken from this one server; the transaction itself is then read and checked
 * by crossCheckedTransaction like any other.
 */
export async function recentTransactionHash(network: 'mainnet' | 'testnet', opts: { fetch: Fetch; servers?: readonly [string, string]; signal?: AbortSignal }): Promise<string> {
  const [a] = opts.servers ?? TX_SERVERS[network];
  const latest = await rpc(opts.fetch, a, 'getLatestLedger', {}, opts.signal);
  const seq = latest.sequence;
  if (typeof seq !== 'number' || seq < 20) throw new LookupError(`${host(a)} returned no ledger number.`);
  // A few ledgers back, so the other server has certainly caught up with them too.
  const list = await rpc(opts.fetch, a, 'getTransactions', { startLedger: seq - 12, pagination: { limit: 50 } }, opts.signal);
  const txs = Array.isArray(list.transactions) ? (list.transactions as { txHash?: unknown; status?: unknown; ledger?: unknown }[]) : [];
  const pick = txs.filter((t) => t.status === 'SUCCESS' && typeof t.txHash === 'string' && typeof t.ledger === 'number' && t.ledger <= seq - 3).at(-1);
  const hash = typeof pick?.txHash === 'string' ? asTxHash(pick.txHash) : undefined;
  if (!hash) throw new LookupError(`${host(a)} listed no recent transaction. Try again in a minute.`);
  return hash;
}

/**
 * The warnings to show for a transaction that is already on the ledger. The Explainer judges a
 * transaction as something about to be signed, so a recorded one whose time limit has since passed
 * gets "expired: it will be rejected", which is wrong for it: it was valid when recorded. Only that
 * warning changes, to a note; every other warning stays as it is.
 */
export function recordedWarnings(warnings: readonly Warning[]): Warning[] {
  return warnings.map((w) =>
    w.code === 'EXPIRED' ? { ...w, severity: 'info', message: `${w.message.replace(/ and will be rejected\.$/, '.')} That is after it was recorded on the ledger, so it was valid then; it could not be submitted again now.` } : w,
  );
}

export const isLookupNetwork = (n: NetworkName): n is 'mainnet' | 'testnet' => n === 'mainnet' || n === 'testnet';
