#!/usr/bin/env node
// Thin wrapper: the command is TypeScript, run through tsx like the rest of this repository.
import { register } from 'tsx/esm/api';

register();
const { main } = await import('../src/main.ts');
await main();
