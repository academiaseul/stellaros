/** Writes docs/openapi.json and docs/API.md from the server's routes: `npm run docs:api -w @stellaros/api`. */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { referenceFiles } from '../src/reference.js';

const docs = (name: string) => fileURLToPath(new URL(`../../../docs/${name}`, import.meta.url));
const { openapi, markdown } = await referenceFiles();
writeFileSync(docs('openapi.json'), openapi);
writeFileSync(docs('API.md'), markdown);
console.log('wrote docs/openapi.json and docs/API.md');
