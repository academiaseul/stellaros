/**
 * The API reference cannot drift from the server: every route is documented, every documented
 * route exists, every error code in the source is in the reference with its one status, and the
 * committed docs/openapi.json and docs/API.md are exactly what the code produces.
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ERRORS, buildOpenApi, routeKey } from "../src/openapi.js";
import { referenceFiles, referenceRoutes } from "../src/reference.js";
import { ROUTE_DOCS } from "../src/route-docs.js";

const src = (name: string) =>
  fileURLToPath(new URL(`../src/${name}`, import.meta.url));
const docs = (name: string) =>
  fileURLToPath(new URL(`../../../docs/${name}`, import.meta.url));

describe("API reference", () => {
  it("documents every production route, and only routes that exist", async () => {
    const production = (await referenceRoutes()).map(routeKey).sort();
    const documented = Object.entries(ROUTE_DOCS)
      .filter(([, d]) => !d.dev)
      .map(([k]) => k)
      .sort();
    expect(production).toEqual(documented);
  });

  it("knows the development-only routes and leaves them out", async () => {
    const all = (await referenceRoutes(true)).map(routeKey).sort();
    expect(all).toEqual(Object.keys(ROUTE_DOCS).sort());
    const dev = Object.entries(ROUTE_DOCS)
      .filter(([, d]) => d.dev)
      .map(([k]) => k);
    expect(dev.length).toBe(3);
    const paths = JSON.stringify(
      buildOpenApi(await referenceRoutes(true)).paths,
    );
    for (const key of dev)
      expect(paths).not.toContain(
        key.split(" ")[1]!.replace(/:([a-zA-Z]+)/g, "{$1}") + '"',
      );
  });

  it("lists every error code in the source, each with the one status the source uses", () => {
    const found = new Map<string, Set<number>>();
    for (const file of readdirSync(src(".")).filter(
      (f) => f.endsWith(".ts") && !f.startsWith("demo"),
    )) {
      // demo*.ts are local demos, not the server
      const text = readFileSync(src(file), "utf8");
      for (const m of text.matchAll(
        /(?:\berr|new ServiceError)\(\s*'([A-Z_]+)',\s*(\d{3})\b/g,
      ))
        found.set(m[1]!, (found.get(m[1]!) ?? new Set()).add(Number(m[2])));
      for (const m of text.matchAll(/send\(\{ error: \{ code: '([A-Z_]+)'/g))
        found.set(m[1]!, found.get(m[1]!) ?? new Set());
    }
    expect(found.size).toBeGreaterThan(60);
    for (const [code, statuses] of found) {
      expect(
        ERRORS[code],
        `${code} is thrown in the source but missing from ERRORS`,
      ).toBeDefined();
      for (const s of statuses)
        expect(s, `${code} is thrown with ${s}`).toBe(ERRORS[code]!.status);
    }
    // Codes that do not appear as a literal next to a status: sign-in errors (auth.ts, mapped to a
    // status by the error handler) and the amount errors of @stellaros/money.
    const elsewhere = [
      "INVALID_LINK",
      "STEP_UP_REQUIRED",
      "TICKET_INVALID",
      "AMOUNT_FORMAT",
      "AMOUNT_INVALID",
      "AMOUNT_NOT_POSITIVE",
      "AMOUNT_OVERFLOW",
      "AMOUNT_PRECISION",
    ];
    const auth = readFileSync(src("auth.ts"), "utf8");
    for (const code of ["INVALID_LINK", "STEP_UP_REQUIRED", "TICKET_INVALID"])
      expect(auth).toContain(`'${code}'`);
    expect(
      Object.keys(ERRORS)
        .filter((c) => !found.has(c))
        .sort(),
    ).toEqual(elsewhere.sort());
  });

  it("documents only known error codes, and every code is used by a route or by every route", () => {
    const used = new Set<string>();
    for (const [key, d] of Object.entries(ROUTE_DOCS))
      for (const code of d.errors) {
        expect(ERRORS[code], `${key} names ${code}`).toBeDefined();
        used.add(code);
      }
    // Answered by any route (the error handler), by the development-only routes, or unreachable
    // through the routes' own checks but kept because the source can produce them.
    const general = [
      "INTERNAL",
      "PAYLOAD_TOO_LARGE",
      "UNSUPPORTED_MEDIA_TYPE",
      "AMOUNT_FORMAT",
      "AMOUNT_INVALID",
      "DECLARED_NOT_HARDWARE",
      "LANE_MISSING",
      "BAD_SCOPES",
      // Checked by the service, but the route's own body check answers first (400 BAD_REQUEST).
      "TOO_MANY_SIGNERS",
      "REASON_TOO_LONG",
    ];
    expect(
      Object.keys(ERRORS)
        .filter((c) => !used.has(c))
        .sort(),
    ).toEqual(general.sort());
  });

  it("matches the committed docs/openapi.json and docs/API.md (run `npm run docs:api -w @stellaros/api`)", async () => {
    const { openapi, markdown } = await referenceFiles();
    expect(readFileSync(docs("openapi.json"), "utf8")).toBe(openapi);
    expect(readFileSync(docs("API.md"), "utf8")).toBe(markdown);
  });

  it("takes request checks from the routes themselves", async () => {
    const doc = buildOpenApi(await referenceRoutes()) as unknown as {
      paths: Record<
        string,
        Record<
          string,
          {
            requestBody?: {
              content: {
                "application/json": { schema: { required: string[] } };
              };
            };
            parameters?: { name: string; in: string }[];
            security: unknown[];
          }
        >
      >;
    };
    const propose = doc.paths["/v1/orgs/{orgId}/proposals"]!.post!;
    expect(
      propose.requestBody!.content["application/json"].schema.required,
    ).toEqual(["walletId", "destination", "asset", "amount"]);
    expect(propose.parameters!.map((p) => `${p.in}:${p.name}`)).toEqual([
      "path:orgId",
      "header:Idempotency-Key",
    ]);
    expect(propose.security).toEqual([{ session: [] }, { apiKey: [] }]);
    // Query parameters come from the routes too, with the limits the server enforces.
    const query = (path: string) =>
      (doc.paths[path]!.get!.parameters as unknown as { name: string; in: string; required: boolean; schema: { maximum?: number } }[]).map(
        (p) => `${p.in}:${p.name}${p.required ? "!" : ""}${p.schema.maximum !== undefined ? `<=${p.schema.maximum}` : ""}`,
      );
    expect(query("/v1/orgs/{orgId}/proposals")).toEqual(["path:orgId!", "query:limit<=100", "query:before"]);
    expect(query("/v1/orgs/{orgId}/audit")).toEqual(["path:orgId!", "query:after<=2147483647", "query:limit<=1000"]);
    const { markdown } = await referenceFiles();
    expect(markdown).toContain("- **Query `before`** (optional, an id)");
    expect(markdown).toContain("- **Query `after`** (optional, a whole number from 0 to 2147483647)");
    // Signing never takes an API key.
    for (const [path, ops] of Object.entries(doc.paths))
      for (const [method, op] of Object.entries(ops))
        if (path.startsWith("/v1/rounds/"))
          expect(
            JSON.stringify(op.security),
            `${method} ${path}`,
          ).not.toContain("apiKey");
  });
});

describe('one error shape, one status per code', () => {
  const setup = async () => {
    const { buildApp } = await import('../src/app.js');
    const { KernelService } = await import('../src/service.js');
    const { FakeChainAccess } = await import('@stellaros/chain-stellar');
    const { createPgliteDb, migrate } = await import('@stellaros/db');
    const db = await createPgliteDb();
    await migrate(db);
    const chain = new FakeChainAccess('testnet');
    const service = new KernelService({ db, chain });
    const org = await service.bootstrapOrg({ name: 'Acme', members: [{ displayName: 'cy', role: 'owner', email: 'cy@acme.test' }] });
    return { app: buildApp(service, { devAuth: true }), org: org.orgId, cy: org.members[0]!.personId, chain };
  };

  it('answers a malformed id with 400 BAD_REQUEST on every route, never a database failure', async () => {
    const { app, org, cy } = await setup();
    const h = { 'x-dev-person': cy };
    for (const url of ['/v1/orgs/nope/wallets', '/v1/orgs/------------------------------------/members', '/v1/orgs/nope/proposals', '/v1/orgs/nope/audit', '/v1/rounds/nope', `/v1/orgs/${org}/proposals/x`, `/v1/orgs/${org}/proposals/${org.toUpperCase()}`]) {
      const res = await app.inject({ method: 'GET', url, headers: h });
      expect(res.statusCode, url).toBe(400);
      expect(res.json().error.code, url).toBe('BAD_REQUEST');
    }
    const res = await app.inject({ method: 'POST', url: '/v1/rounds/nope/reject', headers: h, payload: {} });
    expect(res.json().error.code).toBe('BAD_REQUEST');
  });

  it('answers an unknown address, an oversized body and a non-JSON body in the same shape', async () => {
    const { app, org, cy } = await setup();
    const missing = await app.inject({ method: 'GET', url: '/v1/nothing-here' });
    expect([missing.statusCode, missing.json()]).toEqual([404, { error: { code: 'NOT_FOUND', message: 'no such route' } }]);
    const big = await app.inject({ method: 'POST', url: `/v1/orgs/${org}/members`, headers: { 'x-dev-person': cy, 'content-type': 'application/json' }, payload: JSON.stringify({ pad: 'x'.repeat(300 * 1024) }) });
    expect([big.statusCode, big.json().error.code]).toEqual([413, 'PAYLOAD_TOO_LARGE']);
    const text = await app.inject({ method: 'POST', url: `/v1/orgs/${org}/members`, headers: { 'x-dev-person': cy, 'content-type': 'application/xml' }, payload: '<a/>' });
    expect([text.statusCode, text.json().error.code]).toEqual([415, 'UNSUPPORTED_MEDIA_TYPE']);
    const bad = await app.inject({ method: 'POST', url: `/v1/orgs/${org}/members`, headers: { 'x-dev-person': cy, 'content-type': 'application/json' }, payload: '{nope' });
    expect([bad.statusCode, bad.json().error.code]).toEqual([400, 'BAD_REQUEST']);
    const plain = await app.inject({ method: 'POST', url: `/v1/orgs/${org}/members`, headers: { 'x-dev-person': cy, 'content-type': 'text/plain' }, payload: 'hello' });
    expect([plain.statusCode, plain.json().error.code]).toEqual([415, 'UNSUPPORTED_MEDIA_TYPE']);
    const url = await app.inject({ method: 'GET', url: '/v1/orgs/%zz/wallets' });
    expect([url.statusCode, url.json()]).toEqual([400, { error: { code: 'BAD_REQUEST', message: 'malformed URL' } }]);
  });

  it('refuses a rejection reason over 500 characters, like a cancellation reason', async () => {
    const { app, cy } = await setup();
    const res = await app.inject({ method: 'POST', url: `/v1/rounds/${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}/reject`, headers: { 'x-dev-person': cy }, payload: { reason: 'x'.repeat(501) } });
    expect([res.statusCode, res.json().error.code]).toEqual([400, 'BAD_REQUEST']);
  });

  it('reads a POST with no body as {}: rejecting a round needs no body', async () => {
    const { app, cy } = await setup();
    const round = `${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}`;
    for (const path of ['reject', 'cancel']) {
      const res = await app.inject({ method: 'POST', url: `/v1/rounds/${round}/${path}`, headers: { 'x-dev-person': cy } });
      expect([res.statusCode, res.json().error.code], path).toEqual([404, 'NOT_FOUND']); // past the body check, to the handler
    }
  });

  it('answers 409 ALREADY_IMPORTED when a vault is added twice', async () => {
    const { app, org, cy, chain } = await setup();
    const { Keypair } = await import('@stellar/stellar-sdk');
    const vault = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4)).publicKey();
    chain.addAccount({ address: vault, sequence: 1n, balanceStroops: 10_000_000n, masterWeight: 1, thresholds: { low: 0, medium: 0, high: 0 }, signers: [] });
    const add = () => app.inject({ method: 'POST', url: `/v1/orgs/${org}/wallets/import`, headers: { 'x-dev-person': cy }, payload: { address: vault, purpose: 'operating' } });
    expect((await add()).statusCode).toBe(201);
    const again = await add();
    expect([again.statusCode, again.json().error.code]).toEqual([409, 'ALREADY_IMPORTED']);
  });

  it('serves the reference for its own routes at /v1/openapi.json, without signing in', async () => {
    const { app } = await setup();
    const res = await app.inject({ method: 'GET', url: '/v1/openapi.json' });
    expect(res.statusCode).toBe(200);
    const doc = res.json();
    expect(doc.openapi).toBe('3.1.0');
    expect(Object.keys(doc.paths)).toContain('/v1/orgs/{orgId}/proposals');
    // This server has no sign-in or API key service, so it does not list their routes.
    expect(Object.keys(doc.paths)).not.toContain('/v1/orgs/{orgId}/api-keys');
    expect(JSON.stringify(doc.paths)).not.toContain('/v1/dev/orgs');
  });
});
