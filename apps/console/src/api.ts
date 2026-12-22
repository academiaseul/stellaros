/** The console's calls to the API on its own origin, and two small display helpers. */

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
export async function api<T>(method: 'GET' | 'POST', path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
  const res = await fetch(path, { method, credentials: 'same-origin', headers: { 'content-type': 'application/json', ...headers }, ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}) });
  const data = (await res.json().catch(() => ({}))) as T & { error?: { code: string; message: string } };
  if (!res.ok) throw new ApiError(res.status, data.error?.code ?? 'HTTP', data.error?.message ?? `HTTP ${res.status}`);
  return data;
}

export const short = (a: string | null) => (a && a.length > 16 ? `${a.slice(0, 6)}…${a.slice(-6)}` : (a ?? ''));
export const when = (iso: string) => new Date(iso).toLocaleString();
