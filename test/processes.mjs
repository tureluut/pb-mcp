import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeScratch } from './scratch.mjs';
import { assertTestTarget } from './target.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const win = process.platform === 'win32';
const exe = resolve(process.env.PBMCP_EXE || join(root, win ? 'pbmcp.exe' : 'pbmcp'));
assertTestTarget(exe, root);
const scratch = makeScratch('processes');
const env = { ...process.env, PUREBASIC_MCP_NO_METRICS: '1', PBMCP_PRELOAD: '0',
  PUREBASIC_MCP_INDEX: join(root, 'test/fixtures/docs-index.json') };
const report = spawnSync(exe, ['version'], { env, encoding: 'utf8', timeout: 20000, windowsHide: true });
assert.equal(report.status, 0, report.stderr || String(report.error));
const home = process.env.PUREBASIC_HOME || report.stdout.match(/^PureBasic \S+ - (.+)$/m)?.[1];
assert.ok(home, report.stdout);
const compiler = home === 'pbcompiler' ? home : join(home, win ? 'Compilers/pbcompiler.exe' : 'compilers/pbcompiler');
function compile(source, output) {
  const result = spawnSync(compiler, win ? ['/THREAD', '/CONSOLE', source, '/EXE', output]
    : ['--thread', '--console', source, '--output', output], { env, encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.equal(result.status, 0, result.stdout + result.stderr + String(result.error || ''));
}
const request = (name, args) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) + '\n';
function call(binary, name, args, extra = {}, timeout = 15000) {
  const result = spawnSync(binary, [], { input: request(name, args), env: { ...env, ...extra },
    encoding: 'utf8', timeout, windowsHide: true });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  return JSON.parse(result.stdout.trim());
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function alive(pid) {
  try {
    process.kill(pid, 0);
    if (!win && /\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'))) return false;
    return true;
  } catch (error) { if (error.code === 'ESRCH' || error.code === 'ENOENT') return false; throw error; }
}

const source = join(scratch, 'descendants.pb');
writeFileSync(source, '\uFEFF' + `EnableExplicit
Define base.s = GetEnvironmentVariable("PBMCP_TEST_BASE"), f.i
If ProgramParameter(0) = "child"
  f = CreateFile(#PB_Any, base + "-started")
  If f = 0 : End 20 : EndIf
  CloseFile(f)
  Delay(6000)
  f = CreateFile(#PB_Any, base + "-late")
  If f : CloseFile(f) : EndIf
Else
  Define child.i = RunProgram(ProgramFilename(), "child", "", #PB_Program_Open | #PB_Program_Hide)
  If child = 0 : End 21 : EndIf
  f = CreateFile(#PB_Any, base + "-pid")
  If f = 0 : End 22 : EndIf
  WriteStringN(f, Str(ProgramID(child)), #PB_UTF8)
  WriteStringN(f, ProgramFilename(), #PB_UTF8)
  CloseFile(f)
  Define deadline.i = ElapsedMilliseconds() + 2000
  While FileSize(base + "-started") = -1 And ElapsedMilliseconds() < deadline
    Delay(5)
  Wend
  If FileSize(base + "-started") = -1 : End 23 : EndIf
  CloseProgram(child)
  If ProgramParameter(0) <> "normal" : Delay(12000) : EndIf
EndIf
`);
for (const mode of ['normal', 'timeout', 'server-exit']) {
  const base = join(scratch, mode);
  let server, pid, program;
  try {
    const extra = { PBMCP_TEST_BASE: base };
    if (mode === 'server-exit') {
      server = spawn(exe, [], { env: { ...env, ...extra }, windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
      let error;
      server.on('error', value => { error = value; });
      server.stderr.resume();
      server.stdin.on('error', value => { error = value; });
      server.stdin.end(request('pb_run', { file: source, args: [mode], timeoutMs: 10000 }));
      const deadline = performance.now() + 10000;
      while ((!existsSync(base + '-pid') || !existsSync(base + '-started')) && performance.now() < deadline && !error) await sleep(10);
      assert.ifError(error);
      assert.ok(existsSync(base + '-started'), 'child never started before server shutdown');
      server.kill('SIGKILL');
    } else {
      const response = call(exe, 'pb_run', { file: source, args: [mode], timeoutMs: 1000 }, extra);
      assert.equal(response.result.isError, mode === 'timeout', JSON.stringify(response));
      assert.match(response.result.content[0].text, mode === 'timeout' ? /^TIMEOUT/ : /^exit 0/);
    }
    [pid, program] = readFileSync(base + '-pid', 'utf8').trim().split(/\r?\n/);
    pid = Number(pid);
    assert.ok(Number.isInteger(pid) && pid > 0);
    const deadline = performance.now() + 3000;
    while (alive(pid) && performance.now() < deadline) await sleep(10);
    assert.equal(alive(pid), false, `${mode}: child ${pid} survived`);
    assert.equal(existsSync(base + '-late'), false, `${mode}: child continued writing after return`);
    if (mode !== 'server-exit') assert.equal(existsSync(dirname(program)), false, `${mode}: executable/temp directory was left behind`);
  } finally {
    if (server?.exitCode === null) server.kill('SIGKILL');
    if (!pid && existsSync(base + '-pid')) [pid, program] = readFileSync(base + '-pid', 'utf8').trim().split(/\r?\n/);
    if (pid && alive(Number(pid))) { process.kill(Number(pid), 'SIGKILL'); await sleep(100); }
    if (program) {
      const target = resolve(dirname(dirname(program)));
      assert.equal(relative(tmpdir(), dirname(target)), '');
      assert.ok(basename(target).startsWith('pbmcp-'));
      rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
}

// Linux process-group cleanup cannot reach a descendant that starts a new session.
if (process.platform === 'linux') {
  const detachedSource = join(scratch, 'detached-descendant.pb');
  writeFileSync(detachedSource, '\uFEFF' + `EnableExplicit
ImportC ""
  DetachSession.l() As "setsid"
  DetachedPid.l() As "getpid"
  DetachedWrite.i(fd.l, *buffer, bytes.i) As "write"
EndImport
Define base.s = GetEnvironmentVariable("PBMCP_DETACHED_BASE"), f.i
If ProgramParameter(0) = "detached-child"
  If DetachSession() < 0 : End 30 : EndIf
  f = CreateFile(#PB_Any, base + "-pid")
  If f = 0 : End 31 : EndIf
  WriteStringN(f, Str(DetachedPid()), #PB_UTF8)
  WriteStringN(f, ProgramFilename(), #PB_UTF8)
  CloseFile(f)
  If ProgramParameter(1) <> "silent"
    Define stream.i = 1, *buffer = AllocateMemory(65536)
    If *buffer = 0 : End 35 : EndIf
    If ProgramParameter(1) = "stderr" : stream = 2 : EndIf
    FillMemory(*buffer, 65536, 120)
    If DetachedWrite(stream, *buffer, 1) <> 1 : End 36 : EndIf
  EndIf
  f = CreateFile(#PB_Any, base + "-started")
  If f = 0 : End 34 : EndIf
  CloseFile(f)
  If ProgramParameter(1) <> "silent"
    While DetachedWrite(stream, *buffer, 65536) > 0 : Wend
    FreeMemory(*buffer)
    End
  EndIf
  Delay(12000)
  f = CreateFile(#PB_Any, base + "-late")
  If f : CloseFile(f) : EndIf
Else
  Define child.i = RunProgram(ProgramFilename(), "detached-child " + ProgramParameter(0), "", #PB_Program_Open | #PB_Program_Hide)
  If child = 0 : End 32 : EndIf
  Define deadline.i = ElapsedMilliseconds() + 3000
  While FileSize(base + "-started") = -1 And ElapsedMilliseconds() < deadline : Delay(5) : Wend
  If FileSize(base + "-started") = -1 : End 33 : EndIf
  CloseProgram(child)
  If ProgramParameter(1) = "timeout" : Delay(12000) : EndIf
EndIf
`);
  function isDetachedTestChild(pid, program) {
    try {
      const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      return argv.includes(program) && argv.includes('detached-child');
    } catch { return false; }
  }
  for (const [stream, mode] of [
    ['silent', 'normal'], ['stdout', 'normal'], ['stdout', 'timeout'], ['stderr', 'normal'], ['stderr', 'timeout'],
  ]) {
    const detachedBase = join(scratch, `detached-${stream}-${mode}`);
    let detachedPid, detachedProgram;
    try {
      const response = call(exe, 'pb_run', { file: detachedSource, args: [stream, mode], timeoutMs: 1000 },
        { PBMCP_DETACHED_BASE: detachedBase }, 10000);
      assert.equal(response.result.isError, mode === 'timeout', JSON.stringify(response));
      assert.match(response.result.content[0].text, mode === 'timeout' ? /^TIMEOUT/ : /^exit 0/);
      if (stream !== 'silent') assert.ok(response.result.content[0].text.includes(`--- ${stream} ---\nx`), 'detached output was not captured');
      [detachedPid, detachedProgram] = readFileSync(detachedBase + '-pid', 'utf8').trim().split(/\r?\n/);
      detachedPid = Number(detachedPid);
      assert.ok(Number.isInteger(detachedPid) && detachedPid > 0);
      if (stream === 'silent') {
        assert.ok(isDetachedTestChild(detachedPid, detachedProgram), 'detached child identity did not match its PID marker');
        assert.ok(alive(detachedPid), 'Linux process-group cleanup unexpectedly reached the detached child');
      }
    } finally {
      // Confirm identity before signaling so a recycled PID cannot target another process.
      if (!detachedPid && existsSync(detachedBase + '-pid')) {
        [detachedPid, detachedProgram] = readFileSync(detachedBase + '-pid', 'utf8').trim().split(/\r?\n/);
        detachedPid = Number(detachedPid);
      }
      if (detachedPid && detachedProgram && alive(detachedPid) && isDetachedTestChild(detachedPid, detachedProgram)) {
        try { process.kill(detachedPid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
        const deadline = performance.now() + 3000;
        while (alive(detachedPid) && isDetachedTestChild(detachedPid, detachedProgram) && performance.now() < deadline) await sleep(10);
        assert.ok(!alive(detachedPid) || !isDetachedTestChild(detachedPid, detachedProgram), 'detached test child was not reaped');
      }
    }
  }
} else if (win) {
  console.log('Linux detached-session boundary test skipped on Windows');
}

const stdinReader = join(scratch, 'stdin-reader.pb');
const stdinReady = join(scratch, 'stdin-ready');
writeFileSync(stdinReader, '\uFEFF' + `EnableExplicit
If OpenConsole() = 0 : End 1 : EndIf
Define ready.i = CreateFile(#PB_Any, GetEnvironmentVariable("PBMCP_STDIN_READY"))
If ready = 0 : End 2 : EndIf
CloseFile(ready)
Define byte.a, bytes.i = ReadConsoleData(@byte, 1)
PrintN("PureBasic 6.41")
PrintN("stdin-bytes=" + Str(bytes))
CloseConsole()
`);
const stdinHome = join(scratch, 'stdin-home');
const stdinCompiler = join(stdinHome, win ? 'Compilers/pbcompiler.exe' : 'compilers/pbcompiler');
mkdirSync(dirname(stdinCompiler), { recursive: true });
compile(stdinReader, stdinCompiler);
for (const mode of ['program', 'version']) {
  rmSync(stdinReady, { force: true });
  const stdinServer = spawn(exe, [], { env: { ...env, PBMCP_STDIN_READY: stdinReady,
    ...(mode === 'version' ? { PUREBASIC_HOME: stdinHome } : {}) },
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdinOutput = '', stdinError = '', stdinFailure;
  stdinServer.stdout.setEncoding('utf8').on('data', value => stdinOutput += value);
  stdinServer.stderr.setEncoding('utf8').on('data', value => stdinError += value);
  stdinServer.on('error', error => { stdinFailure = error; });
  stdinServer.stdin.on('error', error => { stdinFailure = error; });
  const stdinClosed = new Promise(resolve => stdinServer.on('close', resolve));
  const stdinTimer = setTimeout(() => stdinServer.kill('SIGKILL'), 15000);
  try {
    stdinServer.stdin.write(mode === 'version' ? request('pb_version', {})
      : request('pb_run', { file: stdinReader, timeoutMs: 3000 }));
    const deadline = performance.now() + 10000;
    while (!existsSync(stdinReady) && stdinServer.exitCode === null && performance.now() < deadline && !stdinFailure) await sleep(10);
    assert.ifError(stdinFailure);
    assert.ok(existsSync(stdinReady), 'stdin reader never started: ' + stdinError);
    stdinServer.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n');
    assert.equal(await stdinClosed, 0, stdinError);
    assert.ifError(stdinFailure);
    const responses = stdinOutput.trim().split('\n').map(JSON.parse);
    assert.equal(responses.length, 2, stdinOutput);
    const runResponse = responses.find(response => response.id === 1);
    assert.equal(runResponse.result.isError, false, stdinOutput);
    assert.match(runResponse.result.content[0].text, mode === 'version' ? /PureBasic 6\.41 — / : /stdin-bytes=0/);
    assert.deepEqual(responses.find(response => response.id === 2), { jsonrpc: '2.0', id: 2, result: {} }, 'child consumed an MCP request');
  } finally {
    clearTimeout(stdinTimer);
    if (stdinServer.exitCode === null) stdinServer.kill('SIGKILL');
    await stdinClosed;
  }
}

// Exercise both real reporters with the state produced by PATH-only discovery.
const reportSource = join(scratch, 'path-report.pb');
const reporter = join(scratch, win ? 'path-report.exe' : 'path-report');
const mainSource = readFileSync(join(root, 'src/main.pb'), 'utf8').replace(/XIncludeFile "([^"]+)"/g,
  (_, file) => `XIncludeFile "${join(root, 'src', file)}"`);
const main = mainSource.replace('Define arg$ = ProgramParameter(0)',
  'gConfigReady = #True\ngPbHome$ = ""\ngCompilerPath$ = "pbcompiler"\ngPbVersion$ = "6.41"\nDefine arg$ = ProgramParameter(0)');
writeFileSync(reportSource, main);
compile(reportSource, reporter);
const pathReport = spawnSync(reporter, ['version'], { env, encoding: 'utf8', timeout: 5000, windowsHide: true });
assert.equal(pathReport.status, 0, pathReport.stderr);
assert.match(pathReport.stdout, /^PureBasic 6\.41 - pbcompiler$/m);
assert.match(call(reporter, 'pb_version', {}).result.content[0].text, /PureBasic 6\.41 — pbcompiler/);

const fakeHome = join(scratch, 'fake-home');
const fakeCompiler = join(fakeHome, win ? 'Compilers/pbcompiler.exe' : 'compilers/pbcompiler');
mkdirSync(dirname(fakeCompiler), { recursive: true });
if (win) {
  const reporterSource = join(scratch, 'discovery-reporter.pb');
  writeFileSync(reporterSource, '\uFEFFEnableExplicit\nIf OpenConsole()\n  PrintN("PureBasic 6.41")\n  CloseConsole()\nEndIf\n');
  const x86Home = join(scratch, 'program-files-x86', 'PureBasic');
  const programHome = join(scratch, 'program-files', 'PureBasic');
  for (const homePath of [x86Home, programHome, fakeHome]) {
    const path = join(homePath, 'Compilers', 'pbcompiler.exe');
    mkdirSync(dirname(path), { recursive: true });
    compile(reporterSource, path);
  }
  // Windows restores ProgramFiles when starting a process; override it inside the probe.
  const discoverySource = join(scratch, 'discovery.pb');
  const discovery = join(scratch, 'discovery.exe');
  writeFileSync(discoverySource, mainSource.replace('Define arg$ = ProgramParameter(0)',
    'SetEnvironmentVariable("ProgramFiles", GetEnvironmentVariable("PBMCP_TEST_PROGRAMFILES"))\n' +
    'SetEnvironmentVariable("ProgramFiles(x86)", GetEnvironmentVariable("PBMCP_TEST_PROGRAMFILES_X86"))\n' +
    'Define arg$ = ProgramParameter(0)'));
  compile(discoverySource, discovery);
  const discoveryEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/^(PUREBASIC_HOME|LOCALAPPDATA|ProgramFiles(?:\(x86\))?)$/i.test(key)));
  const discover = extra => spawnSync(discovery, ['version'], { env: { ...discoveryEnv,
    LOCALAPPDATA: join(scratch, 'no-local-install'), PBMCP_TEST_PROGRAMFILES: '', PBMCP_TEST_PROGRAMFILES_X86: '', ...extra },
    encoding: 'utf8', timeout: 5000, windowsHide: true });
  const programFilesOrder = discover({ PBMCP_TEST_PROGRAMFILES_X86: dirname(x86Home), PBMCP_TEST_PROGRAMFILES: dirname(programHome) });
  assert.equal(programFilesOrder.status, 0, programFilesOrder.stderr);
  assert.ok(programFilesOrder.stdout.includes(x86Home), programFilesOrder.stdout);
  const programFilesOnly = discover({ PBMCP_TEST_PROGRAMFILES: dirname(programHome) });
  assert.equal(programFilesOnly.status, 0, programFilesOnly.stderr);
  assert.ok(programFilesOnly.stdout.includes(programHome), programFilesOnly.stdout);
  const explicitHome = discover({ PUREBASIC_HOME: fakeHome, PBMCP_TEST_PROGRAMFILES_X86: dirname(x86Home), PBMCP_TEST_PROGRAMFILES: dirname(programHome) });
  assert.equal(explicitHome.status, 0, explicitHome.stderr);
  assert.ok(explicitHome.stdout.includes(fakeHome), explicitHome.stdout);
}
const fragment = join(scratch, 'version-fragment.pb');
writeFileSync(fragment, '\uFEFFEnableExplicit\nIf OpenConsole()\n  Print("PureBasic 6.41")\n  Delay(22000)\n  CloseConsole()\nEndIf\n');
compile(fragment, fakeCompiler);
const started = performance.now();
const fragmentReport = call(exe, 'pb_version', {}, { PUREBASIC_HOME: fakeHome }, 19000);
const elapsed = performance.now() - started;
assert.match(fragmentReport.result.content[0].text, /PureBasic 6\.41 — /);
assert.ok(elapsed >= 14500 && elapsed < 18000, `version deadline was bypassed: ${elapsed} ms`);
console.log(`process tests passed (stdin isolation, descendants on success/timeout/server exit${win ? '' : ', Linux detached-session boundary'}, both PATH reporters, partial-line version timeout ${Math.round(elapsed)}ms)`);
