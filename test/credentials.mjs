import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const install = readFileSync(join(root, 'INSTALL.md'), 'utf8');
const command = install.match(/```text\r?\n(node -e ".+")\r?\n```/)?.[1];
assert.ok(command, 'cross-shell credential recipe is missing');
const script = command.match(/^node -e "([\s\S]+)"$/)?.[1];
assert.ok(script, 'credential recipe must be one node -e command');

const args = ['-e', script];
const result = spawnSync(process.execPath, args, { encoding: 'utf8', windowsHide: true, timeout: 5000 });
assert.equal(result.error, undefined, result.error?.message);
assert.equal(result.status, 0, result.stderr);
const lines = result.stdout.trimEnd().split(/\r?\n/);
const token = lines[0]?.match(/^Client token \(copy to the client secret store\): ([0-9a-f]{64})$/)?.[1];
assert.ok(token, result.stdout);
assert.equal(lines[1], 'Verifier JSON (save as auth.json):');
const verifier = JSON.parse(lines[2]);
assert.deepEqual(Object.keys(verifier), ['clients']);
assert.deepEqual(verifier.clients, [{ id: 'workstation', tokenSha256:
  createHash('sha256').update(token, 'ascii').digest('hex') }]);
assert.equal(lines.length, 3, 'the token should be printed exactly once');
assert.ok(args.every(arg => !arg.includes(token)), 'generated token leaked into child arguments');

assert.match(install, /Copy the\s+token directly to the client's secret store and save only the JSON line to\s+`auth\.json`/);
assert.match(install, /does not pass through\s+shell variables or command arguments/);
assert.match(install, /Treat terminal output and any screen or\s+session capture as sensitive/);
assert.match(install, /chmod 600/);
assert.match(install, /protected NTFS ACL/);
console.log('credential setup test passed (documented recipe, token/hash, argument handling and storage guidance)');
