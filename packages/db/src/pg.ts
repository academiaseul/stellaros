/**
 * Production adapter: node-postgres Pool (Railway Postgres now, AWS RDS later). Same Db interface
 * as PGlite, so the kernel and tests are unchanged.
 */
import pg from 'pg';
import type { Db } from './index.js';

type Client = { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> };

export interface PgOptions {
  /**
   * TLS to the database. true: encrypt and verify the server certificate against the system's
   * trusted CAs. 'no-verify': encrypt without checking who answers (an attacker on the path can
   * read everything); only for a provider whose certificate cannot be verified. false/absent: plain.
   */
  ssl?: boolean | 'no-verify';
  max?: number;
  /** Called when an idle pooled connection fails (the database restarted, the network dropped). */
  onError?: (e: Error) => void;
}

/** TLS settings in the URL (sslmode=…) silently override the `ssl` option in node-postgres. */
const URL_TLS = /[?&](ssl|sslmode|sslrootcert|sslcert|sslkey)=/i;

const logError = (e: Error) => console.error(`postgres: connection error: ${e.message}`);

/** The configured pool, exported for tests; use createPgDb. */
export function createPgPool(connectionString: string, opts: PgOptions = {}): pg.Pool {
  if (opts.ssl && URL_TLS.test(connectionString)) throw new Error('set TLS for the database either in DATABASE_URL (sslmode=…) or with DATABASE_SSL, not both');
  const pool = new pg.Pool({
    connectionString,
    max: opts.max ?? 10,
    ...(opts.ssl === true ? { ssl: { rejectUnauthorized: true } } : opts.ssl === 'no-verify' ? { ssl: { rejectUnauthorized: false } } : {}),
  });
  // Without a listener, an error on an idle client (database restart, dropped connection) is an
  // unhandled 'error' event and crashes the process. The pool drops that client and makes new ones.
  pool.on('error', opts.onError ?? logError);
  return pool;
}

export function createPgDb(connectionString: string, opts: PgOptions = {}): Db {
  const pool = createPgPool(connectionString, opts);
  const onError = opts.onError ?? logError;
  // Postgres returns int8/numeric as strings by default; we keep that (money is never a JS number).
  const wrap = (c: Client, inTx: boolean): Db => ({
    query: async <T>(sql: string, params: unknown[] = []) => ({ rows: (await c.query(sql, params)).rows as T[] }),
    tx: async <T>(fn: (db: Db) => Promise<T>) => {
      if (inTx) return fn(wrap(c, true));
      const client = await pool.connect();
      // A checked-out client is not covered by the pool's listener: catch its errors here too, and
      // throw the client away instead of returning a broken connection to the pool.
      let broken: Error | undefined;
      const onClientError = (e: Error) => {
        broken = e;
        onError(e);
      };
      client.on('error', onClientError);
      try {
        await client.query('BEGIN');
        const out = await fn(wrap(client, true));
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch((x: unknown) => {
          broken ??= x instanceof Error ? x : new Error(String(x));
        });
        throw e;
      } finally {
        client.off('error', onClientError);
        client.release(broken);
      }
    },
    close: async () => {
      if (!inTx) await pool.end();
    },
  });
  return wrap(pool, false);
}
