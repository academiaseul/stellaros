/**
 * Database access without Node built-ins, so it also runs in a browser (the public demo, ADR 021).
 * A tiny interface so the kernel is not tied to one driver:
 *   - PGlite (real PostgreSQL compiled to WASM) for development, tests and the browser demo;
 *   - node-postgres in production (./pg.ts).
 * Queries are plain parameterised SQL; no string concatenation of values, ever.
 */
import { PGlite, type PGliteOptions } from '@electric-sql/pglite';

export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  /** Run `fn` in one transaction; everything commits or nothing does. */
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

type Queryable = { query: <T>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }> };

function wrap(q: Queryable, tx: Db['tx'], close: Db['close']): Db {
  return {
    query: <T>(sql: string, params: unknown[] = []) => q.query<T>(sql, params),
    tx,
    close,
  };
}

/**
 * In-memory (no dataDir), on-disk, or (in a browser) `idb://name` PGlite database. Options pass
 * through to PGlite (e.g. `relaxedDurability` for the browser demo: IndexedDB syncs in the
 * background instead of after every query).
 */
export async function createPgliteDb(dataDir?: string, options: Omit<PGliteOptions, 'dataDir'> = {}): Promise<Db> {
  const pg = dataDir ? new PGlite(dataDir, options) : new PGlite(options);
  await pg.waitReady;
  // PGlite has one connection and runs one transaction at a time: a second db.tx (from another
  // request, say) waits until the first commits or rolls back, then runs in its own transaction.
  // t.tx inside a transaction joins it. (Calling the top-level db from inside a transaction would
  // wait for itself; always use the `t` handed to the callback.)
  return wrap(
    pg as unknown as Queryable,
    (fn) =>
      pg.transaction(async (t) => {
        const inner: Db = wrap(t as unknown as Queryable, (nested) => nested(inner), async () => {});
        return fn(inner);
      }),
    () => pg.close(),
  );
}

/** Apply the given SQL migrations (name + script) in name order, skipping applied ones. Idempotent. */
export async function applyMigrations(db: Db, migrations: { name: string; sql: string }[]): Promise<string[]> {
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const applied = new Set((await db.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
  const ran: string[] = [];
  for (const m of [...migrations].sort((a, b) => a.name.localeCompare(b.name))) {
    if (applied.has(m.name)) continue;
    await db.tx(async (t) => {
      for (const stmt of splitSql(m.sql)) await t.query(stmt);
      await t.query('INSERT INTO schema_migrations (name) VALUES ($1)', [m.name]);
    });
    ran.push(m.name);
  }
  return ran;
}

/** Split on semicolons outside $$-quoted bodies and comments. PGlite's query() takes one statement. */
export function splitSql(sql: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inDollar = false;
  const lines = sql.split('\n').filter((l) => !l.trim().startsWith('--'));
  const text = lines.join('\n');
  for (let i = 0; i < text.length; i++) {
    if (text.startsWith('$$', i)) {
      inDollar = !inDollar;
      cur += '$$';
      i++;
      continue;
    }
    const ch = text[i]!;
    if (ch === ';' && !inDollar) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
