/**
 * The server as production wires it (every service on, development shortcuts off), built only to
 * read its routes: the docs script and the drift tests take the API reference from it. It uses an
 * empty in-memory database and a fake chain, and never listens on a port.
 */
import { FakeChainAccess } from '@stellaros/chain-stellar';
import { createPgliteDb } from '@stellaros/db';
import { buildApp } from './app.js';
import { ApiKeyService } from './api-keys.js';
import { AuthService, ConsoleMailer } from './auth.js';
import { KeyRegistrationService } from './key-registration.js';
import { buildOpenApi, renderMarkdown, type CollectedRoute } from './openapi.js';
import { KernelService } from './service.js';
import { VaultSetupService } from './vault-setup.js';
import { WebhookService } from './webhooks.js';

export async function referenceRoutes(devAuth = false): Promise<CollectedRoute[]> {
  const db = await createPgliteDb();
  const chain = new FakeChainAccess('testnet');
  const service = new KernelService({ db, chain });
  const mailer = new ConsoleMailer();
  const auth = new AuthService(db, mailer, { consoleOrigin: 'https://console.invalid' });
  const routes: CollectedRoute[] = [];
  const app = buildApp(service, {
    devAuth,
    auth,
    consoleOrigin: 'https://console.invalid',
    cookieSecure: true,
    apiKeys: new ApiKeyService(db, service),
    keyRegistration: new KeyRegistrationService(db, service, mailer, { log: () => {} }),
    vaultSetup: new VaultSetupService(db, chain, service),
    webhooks: new WebhookService(db, service, { signingKey: 'reference-only-'.repeat(3), transport: async () => ({ status: 204 }) }),
    onRoutes: (r) => routes.push(...r),
  });
  await app.ready();
  await app.close();
  return routes;
}

/** The two committed files, as the code produces them now. */
export async function referenceFiles(): Promise<{ openapi: string; markdown: string }> {
  const routes = await referenceRoutes();
  return { openapi: `${JSON.stringify(buildOpenApi(routes), null, 2)}\n`, markdown: renderMarkdown(routes) };
}
