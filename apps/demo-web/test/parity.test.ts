import { describe, expect, it } from 'vitest';
import { FakeChainAccess } from '@stellaros/chain-stellar';
import { createPgliteDb, migrate } from '@stellaros/db';
import { buildApp } from '../../api/src/app.js';
import { AuthService, ConsoleMailer } from '../../api/src/auth.js';
import { KernelService } from '../../api/src/service.js';
import { VaultSetupService } from '../../api/src/vault-setup.js';
import { DemoBackend } from '../src/backend.js';

describe('demo routes stay in step with the real API', () => {
  it('every /v1 route the demo serves exists in apps/api with the same method and path', async () => {
    const db = await createPgliteDb();
    await migrate(db);
    const chain = new FakeChainAccess('testnet');
    const service = new KernelService({ db, chain });
    const opts = { auth: new AuthService(db, new ConsoleMailer(), { consoleOrigin: 'http://x' }), vaultSetup: new VaultSetupService(db, chain, service) };
    const app = buildApp(service, { devAuth: false, ...opts });
    // The demo registers keys on the development route (the demo has no sign-in), which the real API
    // serves only with development auth (D4). Every other route must exist in production.
    const devApp = buildApp(service, { devAuth: true, ...opts });
    const devOnly = ['POST /v1/signing-keys'];
    await app.ready();
    await devApp.ready();
    const demo = (await DemoBackend.open(db)).routeTable().filter((r) => r.pattern.startsWith('/v1/'));
    expect(demo.length).toBeGreaterThan(15);
    for (const r of demo) {
      const name = `${r.method} ${r.pattern}`;
      const where = devOnly.includes(name) ? devApp : app;
      expect(where.hasRoute({ method: r.method as 'GET', url: r.pattern }), name).toBe(true);
    }
    for (const name of devOnly) expect(app.hasRoute({ method: name.split(' ')[0] as 'POST', url: name.split(' ')[1]! }), `${name} is development-only`).toBe(false);
    await app.close();
    await devApp.close();
  }, 30_000);
});
