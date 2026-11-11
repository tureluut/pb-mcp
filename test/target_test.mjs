import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeScratch } from './scratch.mjs';
import { assertCurrentTarget } from './target.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const scratch = makeScratch('target');
const git = spawnSync('git', ['-C', root, 'rev-parse', 'HEAD'], {
  encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
});
const version = revision => `pbmcp 0.4.0 (build 2026-11-11; revision ${revision}), MCP protocol 2025-03-26`;
if (git.status === 0) {
  const head = git.stdout.trim();
  const stale = (head[0] === '0' ? '1' : '0').repeat(7);
  for (const suffix of ['', '-dirty']) {
    assert.throws(() => assertCurrentTarget(version('g' + stale + suffix), root), /default executable.*checkout HEAD.*rebuild/);
  }
  assert.doesNotThrow(() => assertCurrentTarget(version('g' + head.slice(0, 7)), root));
  assert.doesNotThrow(() => assertCurrentTarget(version('g' + head.slice(0, 7) + '-dirty'), root));
} else {
  console.log('Git checkout unavailable; stale/matching commit assertions skipped');
}
assert.doesNotThrow(() => assertCurrentTarget(version('g0000000'), root, 'explicit executable'));
assert.doesNotThrow(() => assertCurrentTarget(version('unknown'), root));
assert.doesNotThrow(() => assertCurrentTarget('legacy version without revision', root));
assert.doesNotThrow(() => assertCurrentTarget(version('g0000000'), scratch));
assert.doesNotThrow(() => assertCurrentTarget(version('g0000000'), join(scratch, 'missing')));
console.log('test target checks passed (stale/default/current/dirty/override/unknown/no Git)');
