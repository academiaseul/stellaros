/** The process side of the command: real arguments, stdin, fetch and exit code. All logic is in run.ts. */
import type { Fetch } from '@stellaros/lookup';
import { run } from './run.js';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

export async function main(): Promise<void> {
  const out = await run(process.argv.slice(2), {
    // Nothing is read from a keyboard: without an argument, input must be piped in.
    ...(process.stdin.isTTY ? {} : { stdin: readStdin }),
    fetch: fetch as unknown as Fetch,
  });
  if (out.stdout) process.stdout.write(out.stdout);
  if (out.stderr) process.stderr.write(out.stderr);
  process.exitCode = out.code;
}
