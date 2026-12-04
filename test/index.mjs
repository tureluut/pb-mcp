import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeScratch } from './scratch.mjs';
import { assertTestTarget } from './target.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const exe = resolve(process.env.PBMCP_EXE || join(root, 'pbmcp' + (process.platform === 'win32' ? '.exe' : '')));
assertTestTarget(exe, root);
const scratch = makeScratch('index');
const env = { ...process.env, PUREBASIC_MCP_NO_METRICS: '1', PBMCP_DOCS_TIMING: '0' };
const fixturePages = join(root, 'test', 'fixtures_html_scan', 'pages');
const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);
const pages = walk(fixturePages).filter(p => p.endsWith('.html')).sort().map(path => {
  const file = relative(fixturePages, path).replaceAll('\\', '/');
  return { path, library: file.split('/')[0], file };
});
assert.ok(pages.length > 0, 'scanner fixture pages are missing');
const manifest = join(scratch, 'manifest Ω.json');
function batch(entries) {
  writeFileSync(manifest, JSON.stringify(entries));
  return spawnSync(exe, ['scan-batch', manifest], { env, encoding: 'utf8', timeout: 15000, windowsHide: true });
}
const requests = [...pages, ...pages.slice().reverse(), pages[0]];
const scanned = batch(requests);
assert.equal(scanned.status, 0, scanned.stderr);
assert.equal(scanned.stderr, '');
const records = scanned.stdout.trim().split(/\r?\n/);
assert.equal(records.length, requests.length);
for (const [i, request] of requests.entries()) {
  const expected = JSON.parse(readFileSync(join(root, 'test', 'fixtures_html_scan', 'goldens', request.file + '.json'), 'utf8'));
  assert.deepEqual(JSON.parse(records[i]), expected, 'batch parser state leaked into ' + request.file);
  if (request.file === 'Reference/general_rules.html') {
    assert.equal(JSON.parse(records[i]).returnValue, 'Alias marker fixture content.');
  }
}
const defaultPage = pages.find(page => page.file === 'Window/OpenWindow.html');
const defaultExpected = JSON.parse(readFileSync(join(root, 'test', 'fixtures_html_scan', 'goldens', defaultPage.file + '.json'), 'utf8'));
for (const path of [defaultPage.path, relative(root, defaultPage.path), defaultPage.path.replaceAll('\\', '/')]) {
  for (const args of [[], ['Custom'], ['Custom', 'custom.html']]) {
    const scanned = spawnSync(exe, ['scan', path, ...args], { cwd: root, env, encoding: 'utf8', timeout: 5000, windowsHide: true });
    assert.equal(scanned.status, 0, scanned.stderr);
    const library = args[0] || 'Window';
    assert.deepEqual(JSON.parse(scanned.stdout), { ...defaultExpected, library, file: args[1] || library + '/OpenWindow.html' });
  }
}
assert.equal(batch([]).stdout, '');
for (const invalid of [{}, [null], [{ path: 42, library: 'Window', file: 'bad.html' }],
  [{ path: pages[0].path, library: '', file: 'bad.html' }], [{ ...pages[0], path: 'nul\0path' }]]) {
  const failed = batch(invalid);
  assert.notEqual(failed.status, 0, 'invalid manifest was accepted');
  assert.ok(failed.stderr.includes('scanner'), failed.stderr);
}
writeFileSync(manifest, '{oops');
assert.notEqual(spawnSync(exe, ['scan-batch', manifest], { env, timeout: 15000, windowsHide: true }).status, 0);
const partial = batch([pages[0], { ...pages[0], path: join(scratch, 'missing.html') }, pages[1]]);
assert.equal(partial.status, 1);
assert.equal(partial.stdout.trim().split(/\r?\n/).length, 1, 'batch continued after an unreadable page');
assert.match(partial.stderr, /cannot open HTML file/);

// Exercise every formerly fixed-size collection, then a small page in the same batch.
const section = (name, body) => `<html><title>Boundary</title><body><p><b>${name}</b></p>${body}</body></html>`;
const sequence = (count, render) => Array.from({ length: count }, (_, i) => render(i + 1)).join('');
const boundaries = [
  ['syntax', section('Syntax', '<pre>' + sequence(1025, i => `Test${i}()\n`) + '</pre>'), record => {
    assert.equal(record.syntax.length, 1025); assert.equal(record.syntax.at(-1), 'Test1025()');
  }],
  ['description', section('Description', sequence(1025, i => `<p>Block${i}</p>`)), record => {
    assert.ok(record.description.startsWith('Block1')); assert.ok(record.description.endsWith('Block1025'));
  }],
  ['parameters', section('Parameters', '<table>' + sequence(4097, i => `<tr><td>p${i}</td><td>value${i}</td></tr>`) + '</table>'), record => {
    assert.equal(record.parameters.length, 4097); assert.deepEqual(record.parameters.at(-1), { name: 'p4097', description: 'value4097' });
  }],
  ['tables', section('Parameters', '<blockquote>' + sequence(1025, i => `<table><tr><td>p${i}</td><td>value</td></tr></table>`) + '</blockquote>'), record => {
    assert.equal(record.parameters.length, 1025); assert.equal(record.parameters.at(-1).name, 'p1025');
  }],
  ['related', section('See Also', '<p>' + sequence(1025, i => `<a href="test${i}.html">Test${i}()</a> `) + '</p>'), record => {
    assert.equal(record.seeAlso.length, 1025); assert.equal(record.seeAlso.at(-1), 'Test1025');
  }],
  ['examples', section('Example', sequence(4097, i => `<pre>Debug ${i}</pre>`)), record => {
    assert.ok(record.example.startsWith('Debug 1')); assert.ok(record.example.endsWith('Debug 4097'));
  }],
  ['os', section('Supported OS', '<p>' + sequence(1025, i => `OS${i}, `) + '</p>'), record => {
    assert.equal(record.os.length, 1025); assert.equal(record.os.at(-1), 'OS1025');
  }],
  ['script-raw-text', section('Description', '<script>const lookalike = "</scripture>"; const marker = "</body>";</script><p>script survived</p>'), record => {
    assert.equal(record.description, 'script survived');
  }],
  ['style-raw-text', section('Description', '<style>body::after { content: "</body>"; }</StYlE \t><p>style survived</p>'), record => {
    assert.equal(record.description, 'style survived');
  }],
  ['unclosed-raw-text', section('Description', '<script>const marker = "</body>"; <p>must not appear</p>'), record => {
    assert.equal(record.description, '');
  }],
];
const boundaryPages = boundaries.map(([name, html]) => {
  const path = join(scratch, name + '.html');
  writeFileSync(path, html);
  return { path, library: 'Test', file: name + '.html' };
});
const boundaryScan = batch([...boundaryPages, pages[0]]);
assert.equal(boundaryScan.status, 0, boundaryScan.stderr);
const boundaryRecords = boundaryScan.stdout.trim().split(/\r?\n/).map(JSON.parse);
assert.equal(boundaryRecords.length, boundaries.length + 1);
boundaries.forEach(([, , check], i) => check(boundaryRecords[i]));
assert.deepEqual(boundaryRecords.at(-1), JSON.parse(records[0]), 'large page leaked state into the next page');

const docs = join(scratch, 'docs');
mkdirSync(join(docs, 'window'), { recursive: true });
const referenceDir = join(docs, 'Reference');
mkdirSync(referenceDir, { recursive: true });
const commandFiles = ['OpenWindow', 'CloseWindow', 'WindowEvent'];
for (const name of commandFiles) copyFileSync(join(fixturePages, 'Window', name + '.html'), join(docs, 'window', name.toLowerCase() + '.html'));
writeFileSync(join(referenceDir, 'commandindex.html'), commandFiles.map(name => `<a href="../window/${name.toLowerCase()}.html">${name}</a>`).join('\n'));
writeFileSync(join(referenceDir, 'constructs.html'), `<html><head><title>Language constructs</title><style>HiddenHead</style></head><body>
<script>HiddenScript = '</body>';</script><!-- HiddenComment </body> -->
<nav>HiddenNavigation</nav><p>Visible overview with café and 🚀.</p>
<b>Syntax</b><blockquote><pre><b><font color="#006666">CompilerIf</font></b> &lt;constant expression&gt;
  Debug &quot;héllo 🚀&quot;
<b><font color="#3A3966">CompilerEndIf</font></b></pre></blockquote><b>Description</b>
<p>Visible details after the example.</p><table><tr><td>Name</td><td>Description</td></tr></table>
<footer>HiddenFooter</footer></body></html>`);
writeFileSync(join(referenceDir, 'pbconstants.html'), `<html><body><table>
<tr><td>#PB_Fixture</td><td><a href="constructs.html">Language constructs</a></td></tr>
<tr><td>#PB_Window_SystemMenu</td><td><a href="../window/openwindow.html">OpenWindow</a></td></tr>
</table></body></html>`);
const longTitle = 'UserGuide - Compiler directives (for different behavior on different OS)';
writeFileSync(join(referenceDir, 'long.html'), '<html><head><title>' + longTitle + '</title></head><body><p>' + 'Long readable text. '.repeat(2000) + '</p></body></html>');
const output = join(scratch, 'index.json');
function build(binary = exe, nodeArgs = []) {
  return spawnSync(process.execPath, [...nodeArgs, join(root, 'tools', 'build-online-index.mjs'), docs, '--out', output,
    '--pb-version', 'fixture', '--pbmcp', binary], { cwd: root, env, encoding: 'utf8', timeout: 30000, windowsHide: true });
}
const built = build();
assert.equal(built.status, 0, built.stdout + built.stderr);
assert.match(built.stdout, /3 command pages scanned in one process/);
const index = JSON.parse(readFileSync(output, 'utf8'));
assert.equal(index.schemaVersion, 1);
assert.equal(Object.keys(index.referenceText).length, 3, 'reference bodies were duplicated for aliases');
const body = index.referenceText['reference/constructs.html'];
assert.ok(body.includes('Visible overview with café and 🚀.') && body.includes('Visible details after the example.'), body);
assert.ok(body.includes('CompilerIf <constant expression>\n  Debug "héllo 🚀"\nCompilerEndIf'), body);
assert.ok(body.includes('Name Description'), body);
assert.ok(!/Hidden|<font|&quot;|&lt;/.test(body), body);
function docsTool(name, args, file = output) {
  const result = spawnSync(exe, [], { env: { ...env, PUREBASIC_MCP_INDEX: file }, cwd: root, windowsHide: true,
    encoding: 'utf8', timeout: 15000, input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name, arguments: args } }) + '\n' });
  assert.equal(result.status, 0, result.stderr);
  const response = JSON.parse(result.stdout);
  assert.equal(response.result.isError, false, result.stdout);
  return response.result.content[0].text;
}
const command = (name, file) => docsTool('pb_command', { name }, file);
for (const name of ['Language constructs', 'CompilerIf', '#PB_Fixture']) {
  const text = command(name);
  assert.ok(text.includes(body), text);
  assert.ok(!text.includes('fetch the URL'), text);
}
assert.ok(command('#PB_Window_SystemMenu').includes('Syntax: Result = OpenWindow('), 'command-target constant alias required a network fetch');
const long = command(longTitle);
assert.ok(long.includes('truncated') && long.length < 14100 && long.includes('reference/long.html'), long.slice(-200));
const search = docsTool('pb_docs_search', { query: 'Compiler directives' });
const displayedName = /^\d+\. (.+?) \[reference\]/m.exec(search)?.[1];
assert.equal(displayedName, longTitle + ' (reference)');
assert.equal(command(displayedName), long, 'long search result could not be copied into pb_command');
const commandCaps = join(scratch, 'command-caps.json');
writeFileSync(commandCaps, JSON.stringify({ commands: [{ name: 'x'.repeat(128) }], reference: [] }));
assert.ok(command('x'.repeat(128), commandCaps).startsWith('x'.repeat(128) + '  ['));
for (const field of ['syntax', 'parameters']) {
  const content = 'x'.repeat(15000) + 'END_MARKER';
  const entry = { name: 'LongCommand', syntax: ['LongCommand()'], [field]: field === 'syntax'
    ? ['LongCommand(' + content + ')'] : [{ name: 'Value', description: content }] };
  writeFileSync(commandCaps, JSON.stringify({ commands: [entry], reference: [] }));
  const text = command('LongCommand', commandCaps);
  assert.ok(text.startsWith('LongCommand  ['), text.slice(0, 100));
  assert.match(text, /\n… \[\+\d+ chars truncated\]$/);
  assert.ok(text.length < 14100 && !text.includes('END_MARKER'), `${field} exceeded the command cap`);
}
const legacy = join(scratch, 'legacy.json');
delete index.referenceText;
writeFileSync(legacy, JSON.stringify(index));
const fallback = command('Language constructs', legacy);
assert.ok(fallback.includes('Local text is unavailable'), 'old indexes lost their source-URL fallback');
assert.ok(fallback.includes('build.cmd (Windows) or bash build.sh (Linux)'), fallback);
assert.ok(fallback.includes("selected compiler's installed help"), fallback);
assert.ok(fallback.includes('replace index.json (or the file selected by PUREBASIC_MCP_INDEX)'), fallback);
assert.ok(fallback.includes('fetch the full text URL above') && !fallback.includes('build-online-index.mjs'), fallback);
index.referenceText = [];
writeFileSync(legacy, JSON.stringify(index));
assert.ok(command('Language constructs', legacy).includes('Local text is unavailable'), 'invalid optional text map crashed lookup');

// Failed scans/coverage must leave an existing output index intact.
const previous = readFileSync(output);
const mistakenOutput = join(scratch, '--pb-version');
writeFileSync(mistakenOutput, 'keep this file');
const validOptions = [['--out', output], ['--pb-version', 'fixture'], ['--pbmcp', exe]];
for (const option of ['--out', '--pb-version', '--source-json', '--manifest', '--pbmcp']) {
  const validArgs = validOptions.filter(([name]) => name !== option).flat();
  for (const tail of [['--pb-version', 'fixture'], [], ['']]) {
    const failed = spawnSync(process.execPath, [join(root, 'tools', 'build-online-index.mjs'), docs,
      ...validArgs, option, ...tail], { cwd: scratch, env, encoding: 'utf8', timeout: 15000, windowsHide: true });
    assert.ok(readFileSync(mistakenOutput, 'utf8') === 'keep this file', 'missing option value overwrote a flag-named file');
    assert.deepEqual(readFileSync(output), previous, 'invalid options replaced the working index');
    assert.equal(failed.status, 2, failed.stdout + failed.stderr);
    assert.ok(failed.stderr.includes(option + ' requires a value'), failed.stderr);
    assert.equal(failed.stdout, '', 'invalid options reached index generation');
  }
}
const repeatedOption = spawnSync(process.execPath, [join(root, 'tools', 'build-online-index.mjs'), docs,
  ...validOptions.flat(), '--out'], { cwd: scratch, env, encoding: 'utf8', timeout: 15000, windowsHide: true });
assert.equal(repeatedOption.status, 2, repeatedOption.stdout + repeatedOption.stderr);
assert.match(repeatedOption.stderr, /--out requires a value/);
assert.deepEqual(readFileSync(output), previous, 'missing repeated option value replaced the working index');
assert.notEqual(build(join(scratch, 'missing-scanner')).status, 0);
assert.deepEqual(readFileSync(output), previous, 'scanner failure replaced the working index');
const commandIndex = readFileSync(join(referenceDir, 'commandindex.html'));
writeFileSync(join(referenceDir, 'commandindex.html'), '<a href="../window/absent.html">AbsentCommand</a>');
assert.notEqual(build().status, 0);
assert.deepEqual(readFileSync(output), previous, 'coverage failure replaced the working index');
writeFileSync(join(referenceDir, 'commandindex.html'), commandIndex);
writeFileSync(join(referenceDir, 'commandindex.html'), '<html>Maintenance</html>');
const emptyCoverage = build();
assert.notEqual(emptyCoverage.status, 0);
assert.match(emptyCoverage.stderr, /No commands found/);
assert.deepEqual(readFileSync(output), previous, 'empty coverage replaced the working index');
writeFileSync(join(referenceDir, 'commandindex.html'), commandIndex);
const fault = join(scratch, 'write-failure.cjs');
writeFileSync(fault, `const fs = require('node:fs');
const path = require('node:path');
const original = fs.writeFileSync;
const output = ${JSON.stringify(output)};
fs.writeFileSync = function(file, data, options) {
  const target = path.resolve(String(file));
  if (path.dirname(target) === path.dirname(output) &&
      (target === output || /^\\.pbdocs-.*\\.json$/.test(path.basename(target)))) {
    original.call(this, file, 'partial', options);
    throw new Error('simulated partial write failure');
  }
  return original.call(this, file, data, options);
};
require('node:module').syncBuiltinESMExports();
`);
const failedWrite = build(exe, ['--require', fault]);
assert.notEqual(failedWrite.status, 0);
assert.match(failedWrite.stderr, /simulated partial write failure/);
assert.deepEqual(readFileSync(output), previous, 'partial output write damaged the working index');
assert.ok(!readdirSync(scratch).some(name => name.startsWith('.pbdocs-')), 'failed write left a staged index');
console.log('index tests passed (scan defaults/overrides, batch parity/errors, coverage, atomic output, offline text/aliases, legacy fallback, caps)');
