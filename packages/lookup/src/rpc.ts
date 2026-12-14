/**
 * The one way this project talks to a Stellar RPC server: a JSON-RPC POST through a `fetch` the
 * caller passes in (the browser's on the page, Node's in the command line, a fake in tests).
 */

export type Fetch = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export const host = (url: string) => new URL(url).host;

/** Two public mainnet RPC servers run by different operators (Stellar docs, RPC providers). Both allow browser requests. */
export const MAINNET_SERVERS = ['https://rpc.lightsail.network/', 'https://soroban-rpc.mainnet.stellar.gateway.fm'] as const;

export class LookupError extends Error {}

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
