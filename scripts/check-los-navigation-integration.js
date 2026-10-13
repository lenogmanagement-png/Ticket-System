import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { checkLOSIntegration } from '../src/losIntegrationPreflight.js';
import { appVersion } from '../src/appVersion.js';
import { PUBLISHED_SSO_CALLBACK } from '../src/ssoDeployment.js';

const args = process.argv.slice(2);
const option = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
let localGuideText;
try { localGuideText = await readFile(option('--guide-file') || new URL('../integration/portal-handover/handoff-ticketing-switch-system.md', import.meta.url), 'utf8'); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const result = await checkLOSIntegration({
  issuer: process.env.SSO_ISSUER,
  localGuideText,
  ticketingOrigin: option('--ticketing-url') || new URL(PUBLISHED_SSO_CALLBACK).origin,
  registryPath: '/api/navigation/systems',
  accessToken: process.env.LOS_VERIFICATION_ACCESS_TOKEN,
  workspaceSourceSha256: appVersion.sourceSha256,
});
const output = option('--output');
if (output) { await mkdir(dirname(output), { recursive: true }); await writeFile(output, JSON.stringify(result, null, 2) + '\n'); }
console.log(JSON.stringify(result, null, 2));
console.log('Preflight only. No login, module launch, schema update, database/session extraction, or deployment was performed.');
// Success requires a separately performed real, authorized browser verification.
process.exitCode = 2;
