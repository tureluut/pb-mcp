import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { makeScratch } from './scratch.mjs';
import { assertTestTarget } from './target.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const exe = resolve(process.env.PBMCP_EXE || join(root, 'pbmcp' + (process.platform === 'win32' ? '.exe' : '')));
assertTestTarget(exe, root);
const scratch = makeScratch('compiler');
const project = join(scratch, 'project with spaces');
mkdirSync(join(project, 'nested'), { recursive: true });
mkdirSync(join(project, 'assets'), { recursive: true });
const env = { ...process.env, PUREBASIC_MCP_NO_METRICS: '1', PBMCP_DOCS_TIMING: '0',
  PUREBASIC_MCP_INDEX: join(root, 'test', 'fixtures', 'docs-index.json') };
function rpc(calls, overrides = {}) {
  const started = performance.now();
  const result = spawnSync(exe, [], { cwd: root, windowsHide: true, env: { ...env, ...overrides },
    encoding: 'utf8', timeout: 15000,
    input: calls.map(([name, args], i) => JSON.stringify({ jsonrpc: '2.0', id: i + 1,
      method: 'tools/call', params: { name, arguments: args } })).join('\n') + '\n' });
  assert.equal(result.status, 0, result.stderr || String(result.error || result.signal));
  return { responses: result.stdout.trim().split('\n').map(line => JSON.parse(line)), ms: performance.now() - started };
}
function invoke(name, args, overrides) { return rpc([[name, args]], overrides).responses[0]; }
const text = response => response.result.content[0].text;
function ok(response) { assert.equal(response.result.isError, false, text(response)); return text(response); }
function snapshot(dir) {
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? snapshot(path) : [[path, readFileSync(path)]];
  });
}

const main = join(project, 'main.pb');
writeFileSync(main, '\uFEFF' + [
  'EnableExplicit',
  'CompilerIf #PB_Compiler_Thread = 0',
  '  CompilerError "Thread-safe compilation is required"',
  'CompilerEndIf',
  'XIncludeFile "sibling.pbi"', 'IncludePath "nested/"',
  'XIncludeFile "helper.pbi"', 'IncludePath #PB_Compiler_FilePath',
  'DataSection', 'Payload:', 'IncludeBinary "assets/payload.bin"', 'EndDataSection',
  'If OpenConsole()', '  PrintN(SiblingText() + NestedText())',
  '  PrintN("source=" + #PB_Compiler_FilePath)', '  PrintN("payload=" + Str(PeekA(?Payload)))',
  '  If ReadFile(0, "assets/data.txt")', '    PrintN("data=" + ReadString(0, #PB_UTF8))',
  '    CloseFile(0)', '  EndIf', '  CloseConsole()', 'EndIf',
].join('\n'));
writeFileSync(join(project, 'sibling.pbi'), 'Procedure.s SiblingText()\n  ProcedureReturn "sibling+"\nEndProcedure\n');
writeFileSync(join(project, 'nested', 'helper.pbi'), 'Procedure.s NestedText()\n  ProcedureReturn "nested"\nEndProcedure\n');
writeFileSync(join(project, 'assets', 'payload.bin'), Buffer.from([97]));
writeFileSync(join(project, 'assets', 'data.txt'), 'relative-data');
const before = snapshot(project);
assert.match(ok(invoke('pb_check', { file: main })), /^OK — /);
const run = ok(invoke('pb_run', { file: main }));
assert.ok(run.includes('sibling+nested'), run);
assert.ok(!run.includes('source=' + project + sep), run);
assert.match(run, /source=.*[\\/]project[\\/]/);
assert.ok(run.includes('payload=97') && run.includes('data=relative-data'), run);
assert.deepEqual(snapshot(project), before, 'compiler modified the project or left output beside its source');
const whitespaceOutput = join(project, 'whitespace-output.pb');
writeFileSync(whitespaceOutput, '\uFEFF' + `EnableExplicit
If OpenConsole()
  Select ProgramParameter(0)
    Case "text"
      Print("  value  " + Chr(9))
      ConsoleError("  error  " + Chr(9))
    Case "whitespace"
      Print(" " + Chr(9) + Chr(10))
      ConsoleError(" " + Chr(9))
  EndSelect
  CloseConsole()
EndIf
`);
for (const [mode, stdout, stderr] of [
  ['text', '  value  \t', '  error  \t\n'],
  ['whitespace', ' \t\n', ' \t\n'],
  ['empty', '(empty)', ''],
]) {
  const output = ok(invoke('pb_run', { file: whitespaceOutput, args: [mode] }));
  const marker = '\n--- stdout ---\n';
  assert.equal(output.slice(output.indexOf(marker)), marker + stdout + (stderr ? '\n--- stderr ---\n' + stderr : ''),
    `${mode}: program output whitespace changed`);
}
const missingInclude = join(project, 'missing-include.pb');
writeFileSync(missingInclude, 'EnableExplicit\nXIncludeFile "nested/absent.pbi"\n');
for (const tool of ['pb_check', 'pb_run']) {
  const failed = invoke(tool, { file: missingInclude });
  assert.equal(failed.result.isError, true, text(failed));
  assert.ok(text(failed).includes('absent.pbi'), 'missing include diagnostic was lost: ' + text(failed));
}
const brokenMain = join(project, 'broken-main.pb');
const brokenInclude = join(project, 'nested', 'broken.pbi');
writeFileSync(brokenMain, 'EnableExplicit\nXIncludeFile "nested/broken.pbi" ; Dim wrong As Integer\n');
writeFileSync(brokenInclude, 'EnableExplicit\nunknownVariable = 1\n');
for (const tool of ['pb_check', 'pb_run']) {
  const failed = invoke(tool, { file: brokenMain });
  assert.equal(failed.result.isError, true, text(failed));
  assert.match(text(failed), /Line 2: .*variables have to be declared: unknownVariable/);
  assert.ok(text(failed).includes(brokenInclude), 'included source path was lost: ' + text(failed));
  assert.ok(!text(failed).includes('Line 0:'), text(failed));
  assert.ok(!text(failed).includes('PureBasic has no `Dim'), 'hint used the main file instead of the included file');
}

const hintSource = join(scratch, 'hints.pb');
for (const assignment of ['count = 1', 'text$ = "hello"', '*buffer = 0']) {
  const identifier = assignment.split(' ')[0];
  writeFileSync(hintSource, '\uFEFFEnableExplicit\n' + assignment + '\n');
  const failed = invoke('pb_check', { file: hintSource });
  assert.equal(failed.result.isError, true, text(failed));
  const declaration = text(failed).match(/e\.g\. `(Define [^`]+)`/)?.[1];
  assert.equal(declaration, 'Define ' + identifier, text(failed));
  writeFileSync(hintSource, '\uFEFFEnableExplicit\n' + declaration + '\n' + assignment + '\n');
  ok(invoke('pb_check', { file: hintSource }));
}
for (const line of [
  'MissingCommand() ; Dim value As Integer',
  'MissingCommand() ; Sub Example',
  'MissingCommand("Dim value As Integer Sub Example")',
  String.raw`MissingCommand(~"escaped \" Dim value As Integer Sub Example")`,
]) {
  writeFileSync(hintSource, '\uFEFFEnableExplicit\n' + line + '\n');
  const failed = invoke('pb_check', { file: hintSource });
  assert.equal(failed.result.isError, true, text(failed));
  assert.match(text(failed), /Hint: that command does not exist/);
  assert.ok(!text(failed).includes('PureBasic has no `Dim'), text(failed));
  assert.ok(!text(failed).includes('no Sub/End Sub'), text(failed));
}
for (const newline of ['\n', '\r\n', '\r']) {
  writeFileSync(hintSource, '\uFEFF' + ['EnableExplicit', 'Dim value As Integer', ''].join(newline));
  const failed = invoke('pb_check', { file: hintSource });
  assert.equal(failed.result.isError, true, text(failed));
  assert.match(text(failed), /Hint: PureBasic has no `Dim/);
  assert.match(text(failed), /Line 2: 'Dim' syntax/);
}

const hello = join(root, 'test', 'fixtures', 'hello.pb');
const warningSource = join(scratch, 'warnings.pb');
const warningMetrics = join(scratch, 'warning-metrics.jsonl');
const warningProgram = 'EnableExplicit\nCompilerWarning "first warning"\nCompilerWarning "second warning"\n' +
  'If OpenConsole()\n  PrintN("warning program ran")\n  CloseConsole()\nEndIf\n';
writeFileSync(warningSource, warningProgram);
for (const tool of ['pb_check', 'pb_run']) {
  const output = ok(invoke(tool, { file: warningSource }, {
    PUREBASIC_MCP_NO_METRICS: '0', PUREBASIC_MCP_METRICS: warningMetrics }));
  assert.match(output, /Warnings \(2\):\r?\nLine 2: first warning\r?\nLine 3: second warning/);
  if (tool === 'pb_run') assert.ok(output.includes('warning program ran'), output);
}
const includedWarning = join(project, 'nested', 'included-warning.pbi');
const warningEntry = join(project, 'included-warning.pb');
writeFileSync(includedWarning, 'EnableExplicit\n\n\nCompilerWarning "included warning"\n');
writeFileSync(warningEntry, 'EnableExplicit\nXIncludeFile "nested/included-warning.pbi"\n' +
  'If OpenConsole()\n  PrintN("included warning program ran")\n  CloseConsole()\nEndIf\n');
for (const tool of ['pb_check', 'pb_run']) {
  const output = ok(invoke(tool, { file: warningEntry }));
  // PureBasic 6.41 warning records omit the source path, so keep this summary pathless.
  const warning = output.match(/Warnings \(1\):\r?\n([^\r\n]+)/)?.[1];
  assert.equal(warning, 'Line 4: included warning', output);
  if (tool === 'pb_run') assert.ok(output.includes('included warning program ran'), output);
}
for (const record of readFileSync(warningMetrics, 'utf8').trim().split('\n').map(line => JSON.parse(line))) {
  assert.equal(record.ok, true);
  assert.equal(record.errorCount, 0, 'warnings counted as compiler errors');
  assert.deepEqual(record.buckets, []);
}
writeFileSync(warningSource, warningProgram + 'CompilerError "fatal after warnings"\n');
for (const tool of ['pb_check', 'pb_run']) {
  const failed = invoke(tool, { file: warningSource });
  assert.equal(failed.result.isError, true, text(failed));
  assert.match(text(failed), /fatal after warnings/);
  assert.match(text(failed), /Warnings \(2\):/);
}
writeFileSync(warningSource, 'EnableExplicit\n' +
  Array.from({ length: 45 }, (_, i) => 'CompilerWarning "warning ' + i + '"').join('\n'));
for (const tool of ['pb_check', 'pb_run']) {
  const output = ok(invoke(tool, { file: warningSource }));
  assert.match(output, /Warnings \(45\):/);
  assert.match(output, /warning 39/);
  assert.ok(!output.includes('warning 40'), output);
  assert.match(output, /… \+5 more warnings/);
}
for (const message of ['rocket 🚀', 'rocket 🚀 end', '😀😀']) {
  writeFileSync(warningSource, '\uFEFFEnableExplicit\nCompilerWarning "' + message + '"\n');
  for (const tool of ['pb_check', 'pb_run']) {
    assert.ok(ok(invoke(tool, { file: warningSource })).includes('Line 2: ' + message), 'Unicode warning was truncated');
  }
}
const unicodeInclude = join(project, 'nested', 'broken 🚀.pbi');
writeFileSync(brokenMain, '\uFEFFEnableExplicit\nXIncludeFile "nested/broken 🚀.pbi"\n');
writeFileSync(unicodeInclude, '\uFEFFEnableExplicit\nCompilerError "failure 🚀 end 😀"\n');
for (const tool of ['pb_check', 'pb_run']) {
  const failed = invoke(tool, { file: brokenMain });
  assert.equal(failed.result.isError, true, text(failed));
  assert.ok(text(failed).includes('failure 🚀 end 😀'), text(failed));
  assert.ok(text(failed).includes(unicodeInclude), 'Unicode include path was truncated: ' + text(failed));
}
const cappedOutput = join(scratch, 'capped-output.pb');
writeFileSync(cappedOutput, '\uFEFFEnableExplicit\nIf OpenConsole()\n' +
  '  Define value.s = LSet("x", Val(ProgramParameter(0)), "x") + "🚀tail"\n' +
  '  If ProgramParameter(1) = "stderr" : ConsoleError(value) : Else : Print(value) : EndIf\n' +
  '  CloseConsole()\nEndIf\n');
for (const [stream, cap] of [['stdout', 10000], ['stderr', 4000]]) {
  for (const offset of [-2, -1, 0]) {
    const output = ok(invoke('pb_run', { file: cappedOutput, args: [String(cap + offset), stream] }));
    const kept = offset === -1 ? cap - 1 : cap;
    const prefix = ('x'.repeat(cap + offset) + '🚀tail').slice(0, kept);
    assert.ok(output.includes(prefix + '\n… [+' + (cap + offset + 6 + (stream === 'stderr' ? 1 : 0) - kept) + ' chars truncated]'), output.slice(-150));
    assert.ok(!output.includes('\uFFFD'), 'output cap damaged an emoji');
  }
}
const summaryIndex = join(scratch, 'summary-index.json');
for (const offset of [-2, -1, 0]) {
  const description = 'x'.repeat(59 + offset) + '🚀tail';
  writeFileSync(summaryIndex, JSON.stringify({ commands: [{ name: 'Boundary', library: 'Test', description }], reference: [] }));
  const output = ok(invoke('pb_docs_search', { query: 'Boundary' }, { PUREBASIC_MCP_INDEX: summaryIndex }));
  assert.ok(output.includes(' — ' + description.slice(0, offset === -1 ? 58 : 59) + '…'), output);
  assert.ok(!output.includes('\uFFFD'), 'summary cap damaged an emoji');
}
const args = ['alpha', 'beta gamma', '', 'tail\\', 'tab\tvalue', String.raw`\u0000`, String.raw`\\u0000`];
const echoed = ok(invoke('pb_run', { file: hello, args }));
assert.deepEqual(echoed.split(/\r?\n/).filter(line => /^arg\d+=/.test(line)).map(line => line.slice(line.indexOf('=') + 1)), args);
const rejected = invoke('pb_run', { file: hello, args: ['alpha', 'quote "inner" arg'] });
assert.equal(rejected.error?.code, -32602);
assert.match(rejected.error.message, /Double quotes are not supported.*args\.1/);
assert.equal('result' in rejected, false, 'unsupported arguments reached the executable');
for (const value of ['line\nbreak', 'carriage\rreturn']) {
  const invalid = invoke('pb_run', { file: hello, args: ['alpha', value] });
  assert.equal(invalid.error?.code, -32602);
  assert.match(invalid.error.message, /Newlines are not supported.*args\.1/);
}
for (const value of ['nul\0value', '\\' + '\0']) {
  const invalid = invoke('pb_run', { file: hello, args: [value] });
  assert.equal(invalid.error?.code, -32600);
  assert.match(invalid.error.message, /NUL characters are not supported/);
}

const bp = readFileSync(join(root, 'test', 'fixtures', 'bp.pb'), 'utf8').replace(/\r\n/g, '\n');
for (const [name, source] of [['lf', bp], ['crlf', bp.replace(/\n/g, '\r\n')], ['cr', bp.replace(/\n/g, '\r')],
  ['no-final-newline', bp.trimEnd()]]) {
  const file = join(scratch, name + '.pb');
  writeFileSync(file, source);
  const result = ok(invoke('pb_check', { file }));
  assert.ok(result.includes('Best practices (3):') && result.includes('Line 4:') && result.includes('Line 7:'), result);
}
const clean = join(scratch, 'clean.pb');
writeFileSync(clean, '\uFEFFEnableExplicit\nDefine text.s = "Global; Goto EndProcedure"\n; Global Goto\n');
assert.ok(!ok(invoke('pb_check', { file: clean })).includes('Best practices'), 'strings, comments, or BOM confused the lint');
const escaped = join(scratch, 'escaped-strings.pb');
writeFileSync(escaped, '\uFEFF' + [
  'EnableExplicit', 'Procedure Sample()',
  '  Define quote.s = ~"a \\" EndProcedure b"',
  '  Define slash.s = ~"tail\\\\"',
  '  Define path.s = "tail\\"',
  '  Global value.i', 'EndProcedure',
].join('\n'));
const escapedResult = ok(invoke('pb_check', { file: escaped }));
assert.match(escapedResult, /Best practices \(1\):\r?\nLine 6: `Global` inside a procedure/);
const callback = join(scratch, 'callback.pb');
writeFileSync(callback, '\uFEFFEnableExplicit\nProcedureC.i Callback()\n  Global hidden.i\nEndProcedure\nGlobal outside.i\n');
assert.match(ok(invoke('pb_check', { file: callback })),
  /Best practices \(1\):\r?\nLine 3: `Global` inside a procedure/);

const large = join(scratch, 'large.pb');
writeFileSync(large, 'EnableExplicit\n' + '; padding\n'.repeat(50000));
const metrics = join(scratch, 'metrics.jsonl');
const measured = rpc([['pb_check', { file: large }]], { PUREBASIC_MCP_NO_METRICS: '0', PUREBASIC_MCP_METRICS: metrics });
const result = ok(measured.responses[0]);
const reported = Number(/^OK — 50001 lines, (\d+) ms/.exec(result)?.[1]);
const record = JSON.parse(readFileSync(metrics, 'utf8').trim());
assert.ok(Number.isFinite(reported), result);
assert.ok(reported <= record.durationMs && record.durationMs <= measured.ms + 20, 'header/metrics do not measure the full check');
assert.ok(measured.ms - reported < 500, `unreported work: wall=${measured.ms}ms, reported=${reported}ms`);
assert.ok(measured.ms < 2000, `large-file check regressed: ${measured.ms}ms`);
const longLine = join(scratch, 'long-line.pb');
writeFileSync(longLine, ' '.repeat(200000) + 'EnableExplicit\n');
assert.ok(!ok(invoke('pb_check', { file: longLine })).includes('Best practices'));
const streamed = join(scratch, 'streamed.pb');
writeFileSync(streamed, 'EnableExplicit\n' + '; padding\r\n'.repeat(100000));
assert.match(ok(invoke('pb_check', { file: streamed })), /^OK — 100001 lines,/);

const sourceCases = [
  ['empty', '', 0],
  ['unterminated', 'last', 1],
  ['mixed', 'one\rtwo\r\nthree\n\nlast', 5],
  ['crlf-boundary', ' '.repeat(65535) + '\r\n', 1],
  ['utf8-boundary', '\uFEFF' + ' '.repeat(65532) + '🚀\r\nlast', 2],
  ['lint-limit', ' '.repeat(512 * 1024 - 2) + '\r\n', 1],
  ['over-limit', ' '.repeat(512 * 1024 - 1) + '\r\n', 1],
  ['many-chunks', (' '.repeat(65535) + '\r\n').repeat(20) + 'last', 21],
];
const sourceChecks = sourceCases.map(([name, content, lines]) => {
  const file = join(scratch, 'source-' + name + '.txt');
  writeFileSync(file, content);
  return 'If ReadCheckSource("' + file + '", @sourceText) <> ' + lines + ' : End 20 : EndIf\n' +
    (Buffer.byteLength(content) <= 512 * 1024
      ? 'If sourceText\\s <> ReadSourceWhole("' + file + '") : End 21 : EndIf'
      : 'If sourceText\\s <> "" : End 22 : EndIf');
});

// Inspect the capture before tool formatting applies its smaller response cap.
const win = process.platform === 'win32';
const suffix = win ? '.exe' : '';
const version = spawnSync(exe, ['version'], { env, encoding: 'utf8', timeout: 15000, windowsHide: true });
assert.equal(version.status, 0, version.stderr);
const pbHome = process.env.PUREBASIC_HOME || version.stdout.match(/^PureBasic \S+ - ([^\r\n]+)$/m)?.[1];
const compiler = pbHome ? join(pbHome, win ? 'Compilers' : 'compilers', 'pbcompiler' + suffix) : 'pbcompiler';
function compile(file, output) {
  const args = win ? ['/THREAD', '/CONSOLE', file, '/EXE', output] : ['--thread', '--console', file, '--output', output];
  const result = spawnSync(compiler, args, { env, encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.equal(result.status, 0, result.stdout + result.stderr);
}
const linkerSource = join(scratch, 'missing-symbol.pb');
writeFileSync(linkerSource, '\uFEFFEnableExplicit\n' + (win ? 'Import "kernel32.lib"' : 'ImportC ""') +
  '\n  PbmcpMissingLinkSymbol()\nEndImport\nPbmcpMissingLinkSymbol()\n');
ok(invoke('pb_check', { file: linkerSource }));
const linkerFailure = invoke('pb_run', { file: linkerSource });
assert.equal(linkerFailure.result.isError, true, text(linkerFailure));
assert.match(text(linkerFailure), /PbmcpMissingLinkSymbol/, 'linker failure lost the missing symbol');

const fakeHome = join(scratch, 'fake-home');
const invalidHome = join(scratch, 'invalid-home');
const invalidCompiler = join(invalidHome, win ? 'Compilers' : 'compilers', 'pbcompiler' + suffix);
mkdirSync(dirname(invalidCompiler), { recursive: true });
writeFileSync(invalidCompiler, 'not an executable\n');
// An empty PATH also makes the Linux setsid worker fail to start.
const launchFailure = invoke('pb_check', { file: hello }, { PUREBASIC_HOME: invalidHome, PATH: '' });
assert.equal(launchFailure.result.isError, true);
assert.match(text(launchFailure), /Compiler failed to start:/);
assert.ok(text(launchFailure).includes(invalidCompiler), text(launchFailure));
mkdirSync(join(fakeHome, win ? 'Compilers' : 'compilers'), { recursive: true });
const fakeCompilerSource = join(scratch, 'fake-compiler.pb');
writeFileSync(fakeCompilerSource, '\uFEFFEnableExplicit\nIf OpenConsole()\n' +
  `  If ProgramParameter(0) = "${win ? '/VERSION' : '--version'}"\n` +
  '    PrintN("PureBasic 6.41")\n    End 1\n  EndIf\n' +
  '  Define log.s = GetEnvironmentVariable("PBMCP_TEST_ATTEMPTS"), f.i, previous.i\n' +
  '  If log <> ""\n    f = OpenFile(#PB_Any, log, #PB_File_Append)\n    If f = 0 : End 3 : EndIf\n' +
  '    previous = Lof(f)\n    WriteStringN(f, "compile", #PB_UTF8)\n    CloseFile(f)\n  EndIf\n' +
  '  Delay(Val(GetEnvironmentVariable("PBMCP_TEST_COMPILE_DELAY")))\n' +
  '  Select GetEnvironmentVariable("PBMCP_TEST_FAILURE")\n' +
  '    Case "linker"\n      PrintN("Error: Linker")\n      PrintN("error: undefined symbol: PbmcpMissingLinkSymbol")\n' +
  '    Case "assembler"\n      PrintN("Error: Assembler")\n      PrintN("error: invalid instruction")\n' +
  '    Case "source-write"\n      PrintN("Error: Line 2 - error: write failed.")\n' +
  '    Case "write", "recover"\n' +
  '      If GetEnvironmentVariable("PBMCP_TEST_FAILURE") = "recover" And previous > 0 : End 0 : EndIf\n' +
  '      PrintN("Error: Assembler")\n      PrintN("error: write failed.")\n' +
  '    Default\n      ConsoleError("fatal: controlled linker failure")\n  EndSelect\n' +
  '  CloseConsole()\nEndIf\nEnd 2\n');
compile(fakeCompilerSource, join(fakeHome, win ? 'Compilers' : 'compilers', 'pbcompiler' + suffix));
const failureMetrics = join(scratch, 'new-metrics-parent', 'nested', 'metrics.jsonl');
const failure = invoke('pb_run', { file: hello }, { PUREBASIC_HOME: fakeHome,
  PUREBASIC_MCP_NO_METRICS: '0', PUREBASIC_MCP_METRICS: failureMetrics });
assert.equal(failure.result.isError, true, text(failure));
assert.match(text(failure), /controlled linker failure/);
assert.match(text(failure), /Compiler exited with code 2/);
assert.equal(JSON.parse(readFileSync(failureMetrics, 'utf8').trim()).ok, false,
  'stderr-only compiler failure was recorded as success');
const attempts = join(scratch, 'compiler-attempts.txt');
for (const tool of ['pb_check', 'pb_run']) {
  for (const [mode, count, diagnostic] of [
    ['linker', 1, 'PbmcpMissingLinkSymbol'], ['assembler', 1, 'invalid instruction'],
    ['source-write', 1, 'write failed'], ['write', 2, 'write failed'],
  ]) {
    writeFileSync(attempts, '');
    const failed = invoke(tool, { file: hello }, { PUREBASIC_HOME: fakeHome,
      PBMCP_TEST_ATTEMPTS: attempts, PBMCP_TEST_FAILURE: mode });
    assert.equal(failed.result.isError, true, text(failed));
    assert.ok(text(failed).includes(diagnostic), tool + ': lost compiler detail: ' + text(failed));
    assert.equal(readFileSync(attempts, 'utf8').trim().split(/\r?\n/).length, count, tool + ': ' + mode + ' retry count');
  }
}
const retried = rpc([['pb_run', { file: hello }]], { PUREBASIC_HOME: fakeHome,
  PBMCP_TEST_FAILURE: 'write', PBMCP_TEST_COMPILE_DELAY: '200' });
const retryDuration = Number(/compile took (\d+) ms/.exec(text(retried.responses[0]))?.[1]);
assert.ok(retryDuration >= 650 && retryDuration <= retried.ms, 'retry duration omitted an attempt or the backoff: ' + retryDuration);
writeFileSync(attempts, '');
ok(invoke('pb_check', { file: hello }, { PUREBASIC_HOME: fakeHome,
  PBMCP_TEST_ATTEMPTS: attempts, PBMCP_TEST_FAILURE: 'recover' }));
assert.equal(readFileSync(attempts, 'utf8').trim().split(/\r?\n/).length, 2, 'temporary write failure did not recover on retry');
for (const tool of ['pb_check', 'pb_run']) {
  const nestedMetrics = join(scratch, 'metrics-' + tool, 'nested', 'metrics.jsonl');
  ok(invoke(tool, { file: hello }, { PUREBASIC_MCP_NO_METRICS: '0', PUREBASIC_MCP_METRICS: nestedMetrics }));
  assert.equal(JSON.parse(readFileSync(nestedMetrics, 'utf8').trim()).ok, true);
}
const nonzero = join(scratch, 'nonzero.pb');
writeFileSync(nonzero, '\uFEFFEnableExplicit\nEnd 7\n');
const nonzeroMetrics = join(scratch, 'nonzero-metrics.jsonl');
const nonzeroResult = invoke('pb_run', { file: nonzero }, { PUREBASIC_MCP_NO_METRICS: '0', PUREBASIC_MCP_METRICS: nonzeroMetrics });
assert.equal(nonzeroResult.result.isError, true);
assert.match(text(nonzeroResult), /^exit 7 /);
assert.equal(JSON.parse(readFileSync(nonzeroMetrics, 'utf8').trim()).ok, true, 'runtime exit code changed compile-scoped metrics');
const stderrSource = join(scratch, 'oversized-stderr.pb');
const stderrExe = join(scratch, 'oversized-stderr' + suffix);
writeFileSync(stderrSource, '\uFEFF' + `EnableExplicit
If OpenConsole()
  Select ProgramParameter(0)
    Case "long"
      ConsoleError(LSet("x", 10 * 1024 * 1024, "x"))
      Delay(3000)
    Case "flood"
      Repeat
        ConsoleError(LSet("x", 65536, "x"))
      ForEver
    Case "unicode"
      ConsoleError(LSet("x", 65535, "x") + "é🚀" + Chr(10) + Chr(10) + "after")
      PrintN("stdout-only")
    Default
      ConsoleError(LSet("x", 5 * 1024 * 1024, "x"))
  EndSelect
  CloseConsole()
EndIf
`);
compile(stderrSource, stderrExe);
for (const mode of ['long', 'flood']) {
  const timed = rpc([['pb_run', { file: stderrSource, args: [mode], timeoutMs: 1000 }]]);
  const response = timed.responses[0];
  assert.equal(response.result.isError, true);
  const elapsed = Number(/^TIMEOUT after (\d+) ms/.exec(text(response))?.[1]);
  assert.ok(elapsed >= 900 && elapsed < 2000, `${mode}: deadline delayed: ${text(response).slice(0, 100)}`);
  assert.ok(timed.ms < 3000, `${mode}: timeout response took ${timed.ms}ms`);
}
const captureSource = join(scratch, 'capture-probe.pb');
const captureExe = join(scratch, 'capture-probe' + suffix);
const includes = ['console', 'jsonrpc', 'config', 'metrics', 'docs_index', 'tool_check', 'tool_run', 'tools'];
writeFileSync(captureSource, '\uFEFFEnableExplicit\n' + includes.map(name =>
  `XIncludeFile "${join(root, 'src', name + '.pb')}"`).join('\n') + `
If ProgramParameter(0) = "--job-worker" : End RunJobWorker() : EndIf
If OpenConsole() = 0 : End 1 : EndIf
CompilerIf #PB_Compiler_OS = #PB_OS_Windows
  If ProgramParameter(0) = "cleanup"
    CleanupTempDir("")
    CleanupTempDir("${scratch}/already-removed")
    Define cleanupDir.s = "${scratch}/locked-workspace"
    If CreateDirectory(cleanupDir) = 0 : End 30 : EndIf
    Define lockedFile.i = CreateFile(#PB_Any, cleanupDir + "/locked.txt")
    If lockedFile = 0 : End 31 : EndIf
    CleanupTempDir(cleanupDir)
    If FileSize(cleanupDir) <> -2 : End 32 : EndIf
    CloseFile(lockedFile)
    CleanupTempDir(cleanupDir)
    If FileSize(cleanupDir) <> -1 : End 33 : EndIf
    PrintN("cleanup recovered")
    CloseConsole()
    End 0
  EndIf
CompilerEndIf
Define captured.RunResT
RunProcessCapture("${stderrExe}", "", "${scratch}", 10000, @captured)
Define marker$ = Chr(10) + "…[stderr truncated at 4 MB]"
If captured\\spawnFailed Or captured\\timedOut Or captured\\exitCode <> 0 : End 2 : EndIf
If Len(captured\\stderr) <> #MAX_CAPTURE_CHARS + Len(marker$) : End 3 : EndIf
If Right(captured\\stderr, Len(marker$)) <> marker$ : End 4 : EndIf
If Left(captured\\stderr, 16) <> LSet("x", 16, "x") : End 5 : EndIf
RunProcessCapture("${stderrExe}", "unicode", "${scratch}", 5000, @captured)
If captured\\spawnFailed Or captured\\timedOut Or captured\\exitCode <> 0 : End 6 : EndIf
If Right(captured\\stderr, Len("é🚀" + Chr(10) + Chr(10) + "after" + Chr(10))) <> "é🚀" + Chr(10) + Chr(10) + "after" + Chr(10) : End 7 : EndIf
If TrimAll(captured\\stdout) <> "stdout-only" : End 11 : EndIf
Define failed.RunResultT
failed\\compileRes\\spawnFailed = #True
If FindString(FormatRunResult(@failed, "fixture.pb"), "Compiler failed to start.") = 0 : End 8 : EndIf
failed\\compileRes\\spawnFailed = #False
failed\\compileRes\\timedOut = #True
If FindString(FormatRunResult(@failed, "fixture.pb"), "Compiler timeout after 30000 ms") = 0 : End 9 : EndIf
failed\\hasRun = #True
failed\\runRes\\spawnFailed = #True
If FindString(FormatRunResult(@failed, "fixture.pb"), "PROGRAM FAILED TO START") <> 1 : End 10 : EndIf
Define sourceText.String
${sourceChecks.join('\n')}
sourceText\\s = "stale"
If ReadCheckSource("${scratch}/missing-source.pb", @sourceText) <> -1 Or sourceText\\s <> "" : End 23 : EndIf
gRequestCancelled = #True
sourceText\\s = "stale"
If ReadCheckSource("${large}", @sourceText) <> -1 Or sourceText\\s <> "" : End 26 : EndIf
gRequestCancelled = #False
Define diagnosticText.s = LSet("", 1024 * 1024, Chr(10)), parseStarted.i = ElapsedMilliseconds()
NewList parsedErrors.DiagT()
NewList parsedWarnings.DiagT()
ParseDiagnostics(diagnosticText, parsedErrors(), parsedWarnings())
If ListSize(parsedErrors()) Or ListSize(parsedWarnings()) : End 12 : EndIf
If StripCompilerNoise(diagnosticText) <> "" : End 13 : EndIf
Define parseMs.i = ElapsedMilliseconds() - parseStarted
If parseMs > 2000 : End 14 : EndIf
diagnosticText = ReplaceString(Space(128 * 1024), " ", "x" + Chr(10))
parseStarted = ElapsedMilliseconds()
If Len(StripCompilerNoise(diagnosticText)) <> Len(diagnosticText) - 1 : End 18 : EndIf
If ElapsedMilliseconds() - parseStarted > 2000 : End 19 : EndIf
diagnosticText = "Error: in included file 'nested.pbi'" + Chr(13) + Chr(10) + "Error: Line 2 - failure." + Chr(10) + "Warning: Line 3 - warning." + Chr(10) + "Warning: tail"
ParseDiagnostics(diagnosticText, parsedErrors(), parsedWarnings())
If ListSize(parsedErrors()) <> 1 Or ListSize(parsedWarnings()) <> 2 : End 15 : EndIf
FirstElement(parsedErrors())
If parsedErrors()\\line <> 2 Or parsedErrors()\\file <> "nested.pbi" Or parsedErrors()\\message <> "failure" : End 16 : EndIf
If StripCompilerNoise(" " + Chr(10) + "one" + Chr(13) + Chr(10) + Chr(10) + Chr(10) + "two") <> "one" + Chr(10) + Chr(10) + "two" : End 17 : EndIf
Define unicodeRegex.i = CreateRegularExpression(#PB_Any, "prefix (.+?) /(.*)$")
If ReMatch(unicodeRegex, "🚀 prefix café 🚀 /end 😀") = #False : End 24 : EndIf
If gReG1 <> "café 🚀" Or gReG2 <> "end 😀" : End 25 : EndIf
FreeRegularExpression(unicodeRegex)
PrintN("1 MiB diagnostic lines parsed and stripped in " + Str(parseMs) + " ms")
PrintN("stderr capture bounded")
CloseConsole()
`);
compile(captureSource, captureExe);
const captured = spawnSync(captureExe, [], { env, encoding: 'utf8', timeout: 15000, windowsHide: true });
assert.equal(captured.status, 0, `capture probe exit ${captured.status}: ${captured.stdout}${captured.stderr}`);
assert.match(captured.stdout, /stderr capture bounded/);
console.log(captured.stdout.trim());
if (win) {
  const cleanup = spawnSync(captureExe, ['cleanup'], { env, encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.equal(cleanup.status, 0, `cleanup probe exit ${cleanup.status}: ${cleanup.stdout}${cleanup.stderr}`);
  assert.equal(cleanup.stdout.trim(), 'cleanup recovered');
  assert.equal(cleanup.stderr.trim(), `pbmcp: could not remove temporary workspace: ${scratch}/locked-workspace`);

  const lockedProject = join(scratch, 'locked-project');
  mkdirSync(lockedProject);
  const lockedEntry = join(lockedProject, 'main.pb');
  writeFileSync(lockedEntry, '\uFEFFEnableExplicit\nEnd\n');
  compile(hello, join(lockedProject, 'main.exe'));
  copyFileSync(join(lockedProject, 'main.exe'), join(lockedProject, 'PureBasic.exe'));
  const lockedSource = join(scratch, 'locked-executable-probe.pb');
  const lockedExe = join(scratch, 'locked-executable-probe.exe');
  // Lock after real staging, before removal, without a filesystem polling race.
  writeFileSync(lockedSource, '\uFEFFEnableExplicit\n' + includes.slice(0, 6).map(name =>
    `XIncludeFile "${join(root, 'src', name + '.pb')}"`).join('\n') + `
Global lockedFile.i, ownedDir.s
Procedure LockStagedExecutable(SourceFile$, ProjectRoot$, *copy.TempCopyT)
  MakeTempCopy(SourceFile$, ProjectRoot$, *copy)
  If Not *copy\\ok : End 40 : EndIf
  ownedDir = *copy\\dir
  lockedFile = ReadFile(#PB_Any, PathJoin(GetPathPart(*copy\\file), ProgramParameter(0)), #PB_File_SharedRead)
  If lockedFile = 0 : End 41 : EndIf
EndProcedure
Macro MakeTempCopy
  LockStagedExecutable
EndMacro
XIncludeFile "${join(root, 'src', 'tool_run.pb')}"
UndefineMacro MakeTempCopy
XIncludeFile "${join(root, 'src', 'tools.pb')}"
If ProgramParameter(0) = "--job-worker" : End RunJobWorker() : EndIf
If OpenConsole() = 0 : End 1 : EndIf
NewList arguments$()
Define result.RunResultT
RunConsoleProgram("${compiler}", "${lockedEntry}", "", arguments$(), 1000, @result)
CloseFile(lockedFile)
CleanupTempDir(ownedDir)
If result\\hasRun : End 42 : EndIf
If result\\stagingError = "" : End 43 : EndIf
If result\\compileRes\\durationMs <> 0 : End 44 : EndIf
If FileSize(ownedDir) <> -1 : End 45 : EndIf
PrintN(result\\stagingError)
CloseConsole()
`);
  compile(lockedSource, lockedExe);
  for (const [name, diagnostic] of [['main.exe', 'stale staged executable'], ['PureBasic.exe', 'stale fallback executable']]) {
    const locked = spawnSync(lockedExe, [name], { env, encoding: 'utf8', timeout: 10000, windowsHide: true });
    assert.equal(locked.status, 0, `locked ${name}: exit ${locked.status}: ${locked.stdout}${locked.stderr}`);
    assert.ok(locked.stdout.includes(diagnostic), locked.stdout);
    assert.match(locked.stderr, /could not remove temporary workspace:/);
  }
}
console.log(`compiler tests passed (includes/resources/diagnostics, main and included-file warnings, bounded source reads, callback/escaped-string lint, compiler failures, metrics paths, args, output whitespace, stderr caps/UTF-8/deadlines, cleanup diagnostics, locked stale executables); 50,000 lines: ${Math.round(measured.ms)}ms wall, ${reported}ms reported`);
