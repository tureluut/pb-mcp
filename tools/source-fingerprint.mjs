import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export function sourceFingerprint(root, index = JSON.parse(readFileSync(join(root, 'src', 'pbdocs-index.json'), 'utf8'))) {
  const hash = createHash('sha256');
  const files = readdirSync(join(root, 'src')).filter(name => name.endsWith('.pb')).sort().map(name => 'src/' + name);
  files.push('tools/build.mjs', 'tools/source-fingerprint.mjs');
  for (const file of files) hash.update(file).update('\0').update(readFileSync(join(root, file))).update('\0');
  // Use this build's private index when overlapping builds update the shared cache.
  return hash.update('src/pbdocs-index.json\0').update(JSON.stringify(index)).digest('hex');
}
