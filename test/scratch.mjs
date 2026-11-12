import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';

export function makeScratch(name) {
  // Keep diagnostics outside inherited runtime directories that parents clean up.
  const parent = resolve(process.env.PBMCP_TEST_SCRATCH_ROOT || tmpdir());
  process.env.PBMCP_TEST_SCRATCH_ROOT = parent;
  const scratch = resolve(mkdtempSync(join(parent, `pbmcp-${name}-`)));
  const relativeScratch = relative(parent, scratch);
  assert.ok(relativeScratch && !relativeScratch.startsWith('..') &&
    dirname(scratch) === parent && basename(scratch).startsWith(`pbmcp-${name}-`));

  // Keep compiler staging outside the source tree used by each test.
  const runtime = resolve(mkdtempSync(join(parent, `pbmcp-${name}-runtime-`)));
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = runtime;
  process.on('exit', code => {
    if (dirname(scratch) === parent && basename(scratch).startsWith(`pbmcp-${name}-`)) {
      if (code) process.stderr.write(`Test diagnostics retained at: ${scratch}\n`);
      else { try { rmSync(scratch, { recursive: true, force: true }); } catch {} }
      try { rmSync(runtime, { recursive: true, force: true }); } catch {}
    }
  });
  return scratch;
}
