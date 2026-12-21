/**
 * Database access for Node: the browser-safe core (./core.ts) plus migrations read from disk.
 * Queries are plain parameterised SQL; no string concatenation of values, ever.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { applyMigrations, type Db } from './core.js';

export { applyMigrations, createPgliteDb, splitSql, type Db } from './core.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations', import.meta.url));

/** The SQL migrations shipped with this package, in filename order. */
export function readMigrations(): { name: string; sql: string }[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(MIGRATIONS_DIR, name), 'utf8') }));
}

/** Apply pending SQL migrations in filename order. Idempotent. */
export async function migrate(db: Db): Promise<string[]> {
  return applyMigrations(db, readMigrations());
}
