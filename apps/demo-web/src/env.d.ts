/** Virtual module generated at build time from packages/db/migrations/*.sql (see build.ts). */
declare module 'demo:migrations' {
  const migrations: { name: string; sql: string }[];
  export default migrations;
}

/** Which embedded page a bundle is built for (see build.ts). */
declare const __FRAME__: 'console' | 'device';

/** Exact size of pglite.data, which the worker checks after inflating pglite.data.gz (see build.ts). */
declare const __PGLITE_DATA_BYTES__: number;
