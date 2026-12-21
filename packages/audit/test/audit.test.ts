import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createPgliteDb, migrate, splitSql, type Db } from '@stellaros/db';
import { appendAudit, readChain, verifyChain, GENESIS } from '../src/index.js';

let db: Db;
const org = randomUUID();

beforeAll(async () => {
  db = await createPgliteDb();
  expect(await migrate(db)).toEqual(expect.arrayContaining(['001_init.sql', '002_auth.sql']));
  expect(await migrate(db)).toEqual([]); // idempotent
  await db.query('INSERT INTO orgs (id, name, network) VALUES ($1, $2, $3)', [org, 'Acme', 'testnet']);
});
afterAll(() => db.close());

describe('splitSql', () => {
  it('keeps $$ function bodies intact and drops comments', () => {
    const parts = splitSql("-- c\nCREATE TABLE a (x int);\nCREATE FUNCTION f() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'no; really'; END; $$ LANGUAGE plpgsql;");
    expect(parts).toHaveLength(2);
    expect(parts[1]).toContain("RAISE EXCEPTION 'no; really'; END;");
  });
});

describe('audit chain', () => {
  it('appends linked records and verifies', async () => {
    for (const [i, ev] of ['proposal.created', 'round.opened', 'signature.added'].entries()) {
      await db.tx((t) => appendAudit(t, { orgId: org, eventType: ev, subjectRef: `proposal:${i}`, actor: 'person:test', payload: { i }, at: `2026-10-10T00:00:0${i}.000Z` }));
    }
    const chain = await readChain(db, org);
    expect(chain.map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(chain[0]!.prevHash).toBe(GENESIS);
    expect(chain[1]!.prevHash).toBe(chain[0]!.hash);
    expect(verifyChain(chain)).toMatchObject({ ok: true, count: 3, head: chain[2]!.hash });
  });

  it('the database refuses to update or delete audit records', async () => {
    await expect(db.query("UPDATE audit_records SET actor = 'person:mallory' WHERE org_id = $1", [org])).rejects.toThrow(/append-only/);
    await expect(db.query('DELETE FROM audit_records WHERE org_id = $1', [org])).rejects.toThrow(/append-only/);
  });

  it('the verifier detects an altered, removed or reordered export', async () => {
    const chain = await readChain(db, org);
    const altered = structuredClone(chain);
    altered[1]!.payload = { i: 999 };
    expect(verifyChain(altered)).toMatchObject({ ok: false, brokenAt: 2 });

    const removed = chain.filter((r) => r.seq !== 2);
    expect(verifyChain(removed)).toMatchObject({ ok: false, brokenAt: 3 });

    const forgedLink = structuredClone(chain);
    forgedLink[2]!.prevHash = GENESIS;
    expect(verifyChain(forgedLink).ok).toBe(false);
  });

  it('a failed transaction leaves no audit record (atomicity)', async () => {
    const before = (await readChain(db, org)).length;
    await expect(
      db.tx(async (t) => {
        await appendAudit(t, { orgId: org, eventType: 'x', subjectRef: 'y', actor: 'person:test', payload: {}, at: '2026-10-10T00:00:09.000Z' });
        throw new Error('state change failed');
      }),
    ).rejects.toThrow('state change failed');
    expect((await readChain(db, org)).length).toBe(before);
  });
});

describe('concurrent appends for one org', () => {
  const newOrg = async () => {
    const id = randomUUID();
    await db.query('INSERT INTO orgs (id, name, network) VALUES ($1, $2, $3)', [id, 'Fresh', 'testnet']);
    return id;
  };
  const append = (t: Db, orgId: string, n: number) => appendAudit(t, { orgId, eventType: 'x.happened', subjectRef: `x:${n}`, actor: 'person:test', payload: { n }, at: `2026-10-10T00:00:0${n}.000Z` });

  it('two first writes for an org with no records yet take seq 1 and 2, linked', async () => {
    const orgId = await newOrg();
    const written = await Promise.all([1, 2].map((n) => db.tx((t) => append(t, orgId, n))));
    expect(written.map((r) => r.seq).sort()).toEqual([1, 2]);
    const chain = await readChain(db, orgId);
    expect(chain[0]!.prevHash).toBe(GENESIS);
    expect(chain[1]!.prevHash).toBe(chain[0]!.hash);
    expect(verifyChain(chain)).toMatchObject({ ok: true, count: 2 });
  });

  it('a writer that starts while another transaction is open waits for it, and stays atomic', async () => {
    const orgId = await newOrg();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let firstWrote!: () => void;
    const wrote = new Promise<void>((r) => (firstWrote = r));
    const first = db.tx(async (t) => {
      const rec = await append(t, orgId, 1);
      firstWrote();
      await held; // the org is locked from here until this transaction ends
      return rec;
    });
    await wrote;
    // Started while the first transaction is open: its record must chain after the first one, and
    // its failure must roll its own record back.
    const second = db.tx(async (t) => {
      await append(t, orgId, 2);
      throw new Error('state change failed');
    });
    const third = db.tx((t) => append(t, orgId, 3));
    release();
    expect((await first).seq).toBe(1);
    await expect(second).rejects.toThrow('state change failed');
    expect((await third).seq).toBe(2);
    const chain = await readChain(db, orgId);
    expect(chain.map((r) => r.subjectRef)).toEqual(['x:1', 'x:3']);
    expect(verifyChain(chain)).toMatchObject({ ok: true, count: 2 });
  });

  it('locks the org row before reading the head, and refuses an unknown org', async () => {
    const seen: string[] = [];
    const recording = {
      query: async <T>(sql: string): Promise<{ rows: T[] }> => {
        seen.push(sql.replace(/\s+/g, ' ').trim());
        return { rows: (sql.includes('FROM orgs') ? [{ id: org }] : []) as T[] };
      },
    };
    await appendAudit(recording, { orgId: org, eventType: 'x', subjectRef: 'y', actor: 'person:test', payload: {}, at: '2026-10-10T00:00:00.000Z' });
    expect(seen[0]).toBe('SELECT id FROM orgs WHERE id = $1 FOR NO KEY UPDATE');
    expect(seen[1]).toMatch(/^SELECT seq, hash FROM audit_records WHERE org_id = \$1/);
    expect(seen[2]).toMatch(/^INSERT INTO audit_records/);

    await expect(db.tx((t) => append(t, randomUUID(), 1))).rejects.toThrow(/unknown org/);
  });
});
