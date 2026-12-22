/**
 * Re-check a production build in dist/ before it is published (the publish workflow runs this right
 * before staging the files): exactly the expected files, the API address it was built for, the SRI
 * pin, the security headers, and no loopback address, codename or development wording or route.
 *
 *   API_ORIGIN=https://<the API> npm run check:dist -w @stellaros/signer
 */
import { apiOriginProblem, productionDistProblems } from './build-lib.js';

const apiOrigin = process.env.API_ORIGIN?.trim() ?? '';
const originProblem = apiOriginProblem(apiOrigin);
const problems = originProblem ? [`API_ORIGIN ${JSON.stringify(apiOrigin)} ${originProblem}`] : productionDistProblems('dist', apiOrigin);
if (problems.length) {
  console.error(`signer dist check FAILED:\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log(`signer dist check passed: a production build for ${apiOrigin}, nothing forbidden in it`);
