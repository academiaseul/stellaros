/** Migration 005 (key registration, ADR 023) on a database that already holds keys from before it. */
import { describe, expect, it } from 'vitest';
import { applyMigrations, createPgliteDb } from '../src/core.js';
import { readMigrations } from '../src/index.js';

const PERSON = '11111111-1111-4111-8111-111111111111';
const KEY = 'GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR';

describe('migration 005_key_registration', () => {
  it('keeps older keys (registered in development, created when verified) and adds the registration-link table', async () => {
    const db = await createPgliteDb();
    try {
      const all = readMigrations();
      expect(all.map((m) => m.name)).toContain('005_key_registration.sql');
      await applyMigrations(db, all.filter((m) => m.name < '005'));
      await db.query('INSERT INTO persons (id, display_name) VALUES ($1, $2)', [PERSON, 'Ana']);
      await db.query(`INSERT INTO signing_keys (public_key, person_id, device_class, verified_at) VALUES ($1, $2, 'ledger', '2026-10-01T10:00:00Z')`, [KEY, PERSON]);

      expect(await applyMigrations(db, all)).toEqual(['005_key_registration.sql', '006_api_keys.sql', '007_webhooks.sql', '008_webhook_secret_rotation.sql']);
      const row = (await db.query<{ registered_via: string; created_at: Date; declared_hardware: boolean; message: string | null; proof: string | null }>('SELECT registered_via, created_at, declared_hardware, message, proof FROM signing_keys')).rows[0]!;
      expect(row).toMatchObject({ registered_via: 'development', declared_hardware: false, message: null, proof: null });
      expect(new Date(row.created_at).toISOString()).toBe('2026-10-01T10:00:00.000Z');

      // Only a hardware_other key can carry the "declared hardware" flag.
      await expect(db.query('UPDATE signing_keys SET declared_hardware = true')).rejects.toThrow(/signing_keys_declared_is_hardware_other/);
      await db.query(`UPDATE signing_keys SET device_class = 'hardware_other', declared_hardware = true`);
      await expect(db.query(`UPDATE signing_keys SET registered_via = 'console'`)).rejects.toThrow(/check/i);

      // Registration links need a live session row and a 32-hex nonce.
      const ticket = ['h1', PERSON, '22222222-2222-4222-8222-222222222222', 'nope', 'a'.repeat(32), '2026-11-01T12:15:00Z'];
      await expect(db.query('INSERT INTO key_registration_tickets (token_hash, person_id, org_id, session_hash, nonce, expires_at) VALUES ($1, $2, $3, $4, $5, $6)', ticket)).rejects.toThrow(/foreign key/i);
      await db.query(`INSERT INTO orgs (id, name, network) VALUES ($1, 'Acme', 'testnet')`, [ticket[2]]);
      await db.query(`INSERT INTO sessions (token_hash, person_id, expires_at, last_auth_at) VALUES ('s1', $1, '2026-11-02T00:00:00Z', '2026-11-01T12:00:00Z')`, [PERSON]);
      await expect(db.query('INSERT INTO key_registration_tickets (token_hash, person_id, org_id, session_hash, nonce, expires_at) VALUES ($1, $2, $3, $4, $5, $6)', ['h1', PERSON, ticket[2], 's1', 'A'.repeat(32), ticket[5]])).rejects.toThrow(/check/i);
      await db.query('INSERT INTO key_registration_tickets (token_hash, person_id, org_id, session_hash, nonce, expires_at) VALUES ($1, $2, $3, $4, $5, $6)', ['h1', PERSON, ticket[2], 's1', 'a'.repeat(32), ticket[5]]);
      expect((await db.query('SELECT used_at, public_key FROM key_registration_tickets')).rows).toEqual([{ used_at: null, public_key: null }]);
    } finally {
      await db.close();
    }
  });
});
