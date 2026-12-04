// Manual local measurements; deliberately excluded from the acceptance gate.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { arch, cpus, platform, release } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { assertTestTarget } from './target.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const exe = realpathSync(resolve(process.env.PBMCP_EXE || join(root, process.platform === 'win32' ? 'pbmcp.exe' : 'pbmcp')));
assertTestTarget(exe, root);
const indexPath = resolve(process.env.PUREBASIC_MCP_INDEX || join(root, 'src', 'pbdocs-index.json'));
const indexBytes = readFileSync(indexPath);
const index = JSON.parse(indexBytes);
const file = join(root, 'test', 'fixtures', 'hello.pb');
const warmups = 3, samples = 20;
const env = { ...process.env, PUREBASIC_MCP_INDEX: indexPath, PUREBASIC_MCP_NO_METRICS: '1',
  PBMCP_PRELOAD: '0', PBMCP_DOCS_TIMING: '0' };

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
assert.equal(median([3, 1, 2]), 2);
assert.equal(median([4, 1, 3, 2]), 2.5);

function residentBytes(pid) {
  if (process.platform === 'win32') {
    const output = execFileSync(join(process.env.SystemRoot || 'C:/Windows', 'System32', 'tasklist.exe'),
      ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    const memory = new RegExp(`^"[^"]+","${pid}","[^"]*","[^"]*","([^"]+)"\\r?$`, 'm').exec(output)?.[1];
    assert.ok(memory && /\d/.test(memory), 'tasklist did not report the server working set: ' + output);
    return Number(memory.replace(/\D/g, '')) * 1024;
  }
  assert.equal(process.platform, 'linux', 'benchmark supports Windows and Linux');
  const status = readFileSync(`/proc/${pid}/status`, 'utf8');
  const memory = /^VmRSS:\s+(\d+) kB$/m.exec(status)?.[1];
  assert.ok(memory, 'VmRSS is missing from /proc status');
  return Number(memory) * 1024;
}

async function measure() {
  const started = performance.now();
  const child = spawn(exe, [], { cwd: root, env, windowsHide: true, timeout: 60000 });
  const lines = createInterface({ input: child.stdout });
  const responses = lines[Symbol.asyncIterator]();
  let failure, stderr = '', id = 0;
  child.on('error', error => { failure = error; });
  child.stdin.on('error', error => { failure = error; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = new Promise(resolve => child.once('close', resolve));
  async function request(method, params) {
    const requestId = ++id;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n');
    const { value, done } = await responses.next();
    assert.ifError(failure);
    assert.equal(done, false, `server exited before ${method}: ${stderr}`);
    const response = JSON.parse(value);
    assert.equal(response.id, requestId);
    assert.equal(response.error, undefined, JSON.stringify(response));
    assert.ok(response.result && !response.result.isError, JSON.stringify(response));
    return response.result;
  }
  try {
    const initialized = await request('initialize', { protocolVersion: '2025-03-26', capabilities: {},
      clientInfo: { name: 'local-benchmark', version: '1' } });
    const handshakeMs = performance.now() - started;
    assert.equal(initialized.protocolVersion, '2025-03-26');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const rssAfterInitializeBytes = residentBytes(child.pid);
    const firstDocsStarted = performance.now();
    const firstDocs = await request('tools/call', { name: 'pb_command', arguments: { name: 'OpenWindow' } });
    const firstDocsLookupMs = performance.now() - firstDocsStarted;
    const firstDocsText = firstDocs.content[0]?.text;
    assert.ok(typeof firstDocsText === 'string' && /^OpenWindow\s/.test(firstDocsText) && /\n\nSyntax: .+/.test(firstDocsText), JSON.stringify(firstDocs));
    const rssAfterDocsLoadBytes = residentBytes(child.pid);
    const warmDocsStarted = performance.now();
    const warmDocs = await request('tools/call', { name: 'pb_docs_search', arguments: { query: 'window', limit: 5 } });
    const warmDocsSearchMs = performance.now() - warmDocsStarted;
    const warmDocsText = warmDocs.content[0]?.text;
    assert.ok(typeof warmDocsText === 'string' && /window/i.test(warmDocsText) && /\d+\. .+ \([^)]+\) — .+/.test(warmDocsText),
      JSON.stringify(warmDocs));
    const version = (await request('tools/call', { name: 'pb_version', arguments: {} })).content[0].text;
    assert.match(version, /^PureBasic \d+\.\d+ — /m);
    await request('tools/call', { name: 'pb_check', arguments: { file } });
    const checkStarted = performance.now();
    const checked = await request('tools/call', { name: 'pb_check', arguments: { file } });
    const pbCheckMs = performance.now() - checkStarted;
    assert.match(checked.content[0].text, /^OK — /);
    assert.ok(handshakeMs > 0 && rssAfterInitializeBytes > 0 && firstDocsLookupMs > 0
      && rssAfterDocsLoadBytes > 0 && warmDocsSearchMs > 0 && pbCheckMs > 0);
    child.stdin.end();
    assert.equal(await closed, 0, stderr);
    assert.equal(stderr, '');
    return { handshakeMs, rssAfterInitializeBytes, firstDocsLookupMs, rssAfterDocsLoadBytes,
      warmDocsSearchMs, pbCheckMs, version };
  } finally {
    child.stdin.destroy();
    child.kill('SIGKILL');
    await closed;
    lines.close();
  }
}

const results = [];
for (let i = 0; i < warmups + samples; i++) {
  const result = await measure();
  if (i >= warmups) results.push(result);
}
console.log(JSON.stringify({
  measuredAt: new Date().toISOString(),
  environment: { os: platform(), release: release(), architecture: arch(), cpu: cpus()[0]?.model, node: process.version },
  executable: exe,
  version: results[0].version,
  index: { path: indexPath, bytes: indexBytes.length, purebasicVersion: index.purebasicVersion,
    commands: index.commands.length, references: index.reference.length },
  warmups, samples,
  method: 'Fresh process per sample; handshake includes spawn through initialize reply; first docs lookup is pb_command(OpenWindow), then warm pb_docs_search(window), both before pb_version; RSS/working set after initialize and after docs load; pb_check after version discovery and one warm check; preload and metrics disabled.',
  handshakeMsP50: median(results.map(result => result.handshakeMs)),
  rssAfterInitializeMiBP50: median(results.map(result => result.rssAfterInitializeBytes)) / 1024 / 1024,
  firstDocsLookupMsP50: median(results.map(result => result.firstDocsLookupMs)),
  rssAfterDocsLoadMiBP50: median(results.map(result => result.rssAfterDocsLoadBytes)) / 1024 / 1024,
  warmDocsSearchMsP50: median(results.map(result => result.warmDocsSearchMs)),
  pbCheckMsP50: median(results.map(result => result.pbCheckMs)),
}, null, 2));
