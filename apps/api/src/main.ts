/**
 * Development server: PGlite on disk + Stellar testnet RPC. Never mainnet from here.
 *
 *   npm run start -w @stellaros/api
 *
 * Testnet uses SDF's public testnet RPC, so the two-provider cross-check runs with the same
 * endpoint twice (flagged); mainnet requires two independent paid providers (architecture §11.2).
 */
import { RpcChainAccess, QuorumChainAccess } from '@stellaros/chain-stellar';
import { createPgliteDb, migrate } from '@stellaros/db';
import { buildApp } from './app.js';
import { KernelService } from './service.js';

const NETWORK = (process.env.STELLAR_NETWORK ?? 'testnet') as 'testnet' | 'local';
if ((NETWORK as string) === 'mainnet') throw new Error('this development server never targets mainnet');
const RPC = process.env.STELLAR_RPC_URL ?? 'https://soroban-testnet.stellar.org';

const db = await createPgliteDb(process.env.PGLITE_DIR ?? './.data/pglite');
const ran = await migrate(db);
if (ran.length) console.log(`migrations applied: ${ran.join(', ')}`);

const chain = new QuorumChainAccess([new RpcChainAccess(NETWORK, RPC), new RpcChainAccess(NETWORK, RPC)]);
console.warn('WARNING: testnet cross-check uses the same RPC endpoint twice; configure two providers for real use.');

const app = buildApp(new KernelService({ db, chain }), { devAuth: true, logger: true });
await app.listen({ host: '127.0.0.1', port: Number(process.env.PORT ?? 8788) });
