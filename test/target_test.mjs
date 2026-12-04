import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeScratch } from './scratch.mjs';
import { assertCurrentTarget, assertTestTarget } from './target.mjs';
import { sourceFingerprint } from '../tools/source-fingerprint.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const scratch = makeScratch('target');
const git = spawnSync('git', ['-C', root, 'rev-parse', 'HEAD'], {
  encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
});
const version = (revision, fingerprint = '') => `pbmcp 0.4.0 (build 2026-11-11; revision ${revision}), MCP protocol 2025-03-26` +
  (fingerprint ? '\nSource fingerprint: sha256-' + fingerprint : '');
if (git.status === 0) {
  const head = git.stdout.trim();
  const stale = (head[0] === '0' ? '1' : '0').repeat(7);
  for (const suffix of ['', '-dirty']) {
    assert.throws(() => assertCurrentTarget(version('g' + stale + suffix), root), /default executable.*checkout HEAD.*rebuild/);
  }
  for (const suffix of ['', '-dirty']) {
    const current = 'g' + head.slice(0, 7) + suffix;
    assert.doesNotThrow(() => assertCurrentTarget(version(current, sourceFingerprint(root)), root));
    assert.throws(() => assertCurrentTarget(version(current, '0'.repeat(64)), root), /source fingerprint.*uncommitted.*rebuild/);
    assert.throws(() => assertCurrentTarget(version(current), root), /no source fingerprint.*rebuild/);

    const staleBuild = 'g' + stale + suffix;
    assert.doesNotThrow(() => assertCurrentTarget(version(staleBuild, sourceFingerprint(root)), root));
    assert.throws(() => assertCurrentTarget(version(staleBuild, '0'.repeat(64)), root), /source fingerprint.*uncommitted.*rebuild/);
  }
} else {
  console.log('Git checkout unavailable; stale/matching commit assertions skipped');
}
assert.doesNotThrow(() => assertCurrentTarget(version('g0000000'), root, 'explicit executable'));
assert.doesNotThrow(() => assertCurrentTarget(version('unknown'), root));
assert.doesNotThrow(() => assertCurrentTarget('legacy version without revision', root));
assert.doesNotThrow(() => assertCurrentTarget(version('g0000000'), scratch));
assert.doesNotThrow(() => assertCurrentTarget(version('g0000000'), join(scratch, 'missing')));

mkdirSync(join(scratch, 'src'));
mkdirSync(join(scratch, 'tools'));
const inputs = ['src/main.pb', 'src/include.pb', 'src/pbdocs-index.json', 'tools/build.mjs', 'tools/source-fingerprint.mjs'];
for (const file of inputs) writeFileSync(join(scratch, file), file.endsWith('.json') ? '{"commands":[]}' : file + '\n');
const original = sourceFingerprint(scratch);
const report = version('unknown', original);
assert.doesNotThrow(() => assertCurrentTarget(report, scratch));
for (const file of inputs) {
  const path = join(scratch, file), before = readFileSync(path);
  writeFileSync(path, file.endsWith('.json') ? '{"commands":["changed"]}' : before + 'changed\n');
  assert.throws(() => assertCurrentTarget(report, scratch), /source fingerprint.*rebuild/, file);
  assert.doesNotThrow(() => assertCurrentTarget(report, scratch, 'explicit executable'));
  writeFileSync(path, before);
  assert.equal(sourceFingerprint(scratch), original);
}
writeFileSync(join(scratch, 'README.md'), 'documentation-only edit');
assert.equal(sourceFingerprint(scratch), original);
writeFileSync(join(scratch, 'src', 'new.pb'), 'new source file');
assert.throws(() => assertCurrentTarget(report, scratch), /source fingerprint.*rebuild/);
const savedEnv = { NODE_OPTIONS: process.env.NODE_OPTIONS, PBMCP_EXE: process.env.PBMCP_EXE };
const reporter = join(scratch, 'version reporter.cjs');
try {
  delete process.env.PBMCP_EXE;
  process.env.NODE_OPTIONS = '--require "' + reporter.replaceAll('\\', '/') + '"';
  writeFileSync(reporter, 'process.stdout.write(' + JSON.stringify(version('unknown', sourceFingerprint(scratch))) + '); process.exit(0);');
  assert.doesNotThrow(() => assertTestTarget(process.execPath, scratch));
  writeFileSync(reporter, 'process.stdout.write(' + JSON.stringify(version('unknown', '0'.repeat(64))) + '); process.exit(0);');
  assert.throws(() => assertTestTarget(process.execPath, scratch), /source fingerprint.*rebuild/);
  writeFileSync(reporter, 'process.exit(7);');
  assert.throws(() => assertTestTarget(process.execPath, scratch), error => error.status === 7);
  process.env.PBMCP_EXE = 'explicit executable';
  assert.doesNotThrow(() => assertTestTarget(join(scratch, 'missing executable'), scratch));
} finally {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
console.log('test target checks passed (commit/source mismatch, uncommitted/new inputs, docs-only edits, override, legacy/no Git, executable probe and failure)');
