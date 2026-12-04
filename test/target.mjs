import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { sourceFingerprint } from '../tools/source-fingerprint.mjs';

export function assertTestTarget(executable, root) {
  if (process.env.PBMCP_EXE) return;
  const version = execFileSync(executable, ['version'], {
    cwd: root, encoding: 'utf8', timeout: 20000, windowsHide: true,
    env: { ...process.env, PUREBASIC_MCP_NO_METRICS: '1', PBMCP_DOCS_TIMING: '0', PBMCP_PRELOAD: '0',
      PUREBASIC_MCP_INDEX: join(root, 'test', 'fixtures', 'docs-index.json') },
  });
  assertCurrentTarget(version, root);
}

export function assertCurrentTarget(version, root, explicitExecutable) {
  if (explicitExecutable) return;
  const rebuild = process.platform === 'win32' ? './build.cmd test' : 'bash build.sh test';
  const fingerprint = version.match(/^Source fingerprint: sha256-([0-9a-f]{64})\r?$/m)?.[1];
  if (fingerprint && fingerprint !== sourceFingerprint(root)) {
    throw new Error(`default executable source fingerprint differs from the current build inputs (including uncommitted changes). Run ${rebuild} to rebuild and test the current source.`);
  }
  if (fingerprint) return;
  const revision = version.match(/\brevision g([0-9a-f]+)(?:-dirty)?\)/i)?.[1];
  if (!revision) return;
  const git = spawnSync('git', ['-C', root, 'rev-parse', 'HEAD'], {
    encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (git.error || git.status !== 0) return;
  const head = git.stdout.trim();
  if (head.startsWith(revision)) {
    throw new Error(`default executable has no source fingerprint. Run ${rebuild} to rebuild and test the current source.`);
  }
  throw new Error(`default executable was built from g${revision}, but checkout HEAD is g${head.slice(0, 7)}. Run ${rebuild} to rebuild and test the current source.`);
}
