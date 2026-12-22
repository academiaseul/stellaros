import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgliteDb, type Db } from '../src/core.js';

let db: Db;
beforeAll(async () => {
  db = await createPgliteDb();
  await db.query('CREATE TABLE t (n int PRIMARY KEY)');
});
afterAll(() => db.close());

const rows = async () => (await db.query<{ n: number }>('SELECT n FROM t ORDER BY n')).rows.map((r) => r.n);

describe('PGlite transactions', () => {
  it('a transaction started while another is open waits for it and runs in its own transaction', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const open = new Promise<void>((r) => (started = r));
    const order: string[] = [];
    const first = db.tx(async (t) => {
      await t.query('INSERT INTO t VALUES (1)');
      started();
      await held;
      order.push('first done');
    });
    await open;
    // Before the fix this one was taken for a nested call and ran outside any transaction, so its
    // first insert survived the failure.
    const second = db.tx(async (t) => {
      order.push('second starts');
      await t.query('INSERT INTO t VALUES (2)');
      throw new Error('fails after a write');
    });
    release();
    await first;
    await expect(second).rejects.toThrow('fails after a write');
    expect(order).toEqual(['first done', 'second starts']);
    expect(await rows()).toEqual([1]);
  });

  it('t.tx inside a transaction joins it: one commit or one rollback', async () => {
    await expect(
      db.tx(async (t) => {
        await t.tx((inner) => inner.query('INSERT INTO t VALUES (3)'));
        throw new Error('outer fails');
      }),
    ).rejects.toThrow('outer fails');
    expect(await rows()).toEqual([1]);
    await db.tx((t) => t.tx((inner) => inner.query('INSERT INTO t VALUES (4)')));
    expect(await rows()).toEqual([1, 4]);
  });
});
