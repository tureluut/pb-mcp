import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { makeScratch } from './scratch.mjs';

makeScratch('scratch-test');
const parent = process.env.PBMCP_TEST_SCRATCH_ROOT;
const helper = new URL('./scratch.mjs', import.meta.url).href;
const script = `
import { makeScratch } from ${JSON.stringify(helper)};
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const scratch = makeScratch('scratch-probe');
const runtime = tmpdir();
writeFileSync(join(scratch, 'evidence.txt'), 'failure evidence');
writeFileSync(join(runtime, 'runtime.txt'), 'ephemeral output');
console.log(JSON.stringify({ scratch, runtime }));
if (process.argv[1] === 'throw') throw new Error('controlled test failure');
process.exit(Number(process.argv[1]));
`;
function run(source, mode) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source, mode], {
    encoding: 'utf8', windowsHide: true, timeout: 5000,
  });
  assert.ifError(result.error);
  return result;
}
for (const mode of ['0', '1', 'throw', 'nested']) {
  const source = mode === 'nested' ? `
    import { makeScratch } from ${JSON.stringify(helper)};
    import { spawnSync } from 'node:child_process';
    makeScratch('scratch-parent');
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(script)}, '1'],
      { encoding: 'utf8', windowsHide: true });
    process.stdout.write(child.stdout);
    process.stderr.write(child.stderr);
  ` : script;
  const result = run(source, mode);
  assert.equal(result.status, mode === '0' || mode === 'nested' ? 0 : 1, result.stderr);
  const { scratch, runtime } = JSON.parse(result.stdout);
  assert.equal(dirname(scratch), parent);
  assert.ok(basename(scratch).startsWith('pbmcp-scratch-probe-'));
  assert.equal(existsSync(runtime), false, 'runtime workspace survived exit');
  try {
    if (mode === '0') {
      assert.equal(existsSync(scratch), false);
      assert.equal(result.stderr, '');
    } else {
      assert.equal(readFileSync(join(scratch, 'evidence.txt'), 'utf8'), 'failure evidence');
      assert.ok(result.stderr.includes(`Test diagnostics retained at: ${scratch}`), result.stderr);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
console.log('scratch tests passed (success cleanup, failure/exception retention, runtime cleanup, nested-run retention)');
