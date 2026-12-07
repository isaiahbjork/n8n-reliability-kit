// Runs `provision.mjs --production` twice against the local n8n and checks that the second run keeps
// every Kit workflow id and every row in the kit's tables. CI runs it after the end-to-end test.
//
//   node scripts/check-production.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { connect, root, rows } from './lib-n8n.mjs';

const run = () => {
  execFileSync('node', ['scripts/provision.mjs', '--production', '--smtp-credential', 'Mailpit SMTP (local)'], { cwd: root, stdio: 'inherit' });
  return JSON.parse(fs.readFileSync(path.join(root, '.run', 'provisioned.json'), 'utf8')).workflows;
};
const n8n = await connect();
const before = { keys: (await rows(n8n, 'kit_keys')).length, dead: (await rows(n8n, 'kit_dead_letters')).length };
const first = run();
const second = run();
const after = { keys: (await rows(n8n, 'kit_keys')).length, dead: (await rows(n8n, 'kit_dead_letters')).length };
const moved = Object.keys(first).filter((name) => first[name] !== second[name]);
const problems = [];
if (moved.length) problems.push(`workflow ids changed: ${moved.join(', ')}`);
if (after.keys !== before.keys || after.dead !== before.dead) problems.push(`rows changed: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
if (problems.length) {
  console.error('FAIL: ' + problems.join('; '));
  process.exit(1);
}
console.log(`PASS: ${Object.keys(second).length} Kit workflows kept their ids; ${after.keys} claims and ${after.dead} dead letters kept`);
