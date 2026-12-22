import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPgPool } from '../src/pg.js';

// Pools connect lazily: nothing here opens a connection.
const URL = 'postgres://u:p@127.0.0.1:1/db';
const pools: { end: () => Promise<void> }[] = [];
const pool = (...args: Parameters<typeof createPgPool>) => {
  const p = createPgPool(...args);
  pools.push(p);
  return p;
};
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(pools.splice(0).map((p) => p.end()));
});

describe('node-postgres pool', () => {
  it('DATABASE_SSL=1 verifies the server certificate; no-verify is explicit; default is plain', () => {
    expect(pool(URL, { ssl: true }).options.ssl).toEqual({ rejectUnauthorized: true });
    expect(pool(URL, { ssl: 'no-verify' }).options.ssl).toEqual({ rejectUnauthorized: false });
    expect(pool(URL).options.ssl).toBeUndefined();
    expect(pool(URL, { ssl: false }).options.ssl).toBeUndefined();
  });

  it('refuses TLS settings in both the URL and the option (the URL would silently win)', () => {
    expect(() => createPgPool(`${URL}?sslmode=no-verify`, { ssl: true })).toThrow(/not both/);
    expect(() => createPgPool(`${URL}?application_name=x&sslmode=require`, { ssl: 'no-verify' })).toThrow(/not both/);
    expect(pool(`${URL}?sslmode=require`).options.connectionString).toContain('sslmode=require');
  });

  it('an idle-connection error is handled instead of crashing the process', () => {
    const seen: string[] = [];
    const p = pool(URL, { onError: (e) => seen.push(e.message) });
    // An EventEmitter 'error' with no listener throws; with one, it is just reported.
    expect(() => p.emit('error', new Error('terminating connection due to administrator command'))).not.toThrow();
    expect(seen).toEqual(['terminating connection due to administrator command']);

    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => pool(URL).emit('error', new Error('connection reset'))).not.toThrow();
    expect(logged).toHaveBeenCalledWith('postgres: connection error: connection reset');
  });
});
