import { spawnSync } from 'node:child_process';

export function staleTargetWarning(version, root, explicitExecutable) {
  if (explicitExecutable) return '';
  const revision = version.match(/\brevision g([0-9a-f]+)(?:-dirty)?\)/i)?.[1];
  if (!revision) return '';
  const git = spawnSync('git', ['-C', root, 'rev-parse', 'HEAD'], {
    encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (git.error || git.status !== 0) return '';
  const head = git.stdout.trim();
  if (head.startsWith(revision)) return '';
  const rebuild = process.platform === 'win32' ? './build.cmd test' : 'bash build.sh test';
  return `WARNING: default executable was built from g${revision}, but checkout HEAD is g${head.slice(0, 7)}. Run ${rebuild} to rebuild and test the current source.`;
}
