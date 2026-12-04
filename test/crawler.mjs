import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeScratch } from './scratch.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const crawler = join(root, 'tools', 'fetch-online-docs.mjs');
const scratch = makeScratch('crawler');
let mode = 'missing';
let transientAttempts = 0;
let missingAttempts = 0;
let requestCount = 0;
let raceTarget;
let referenceResponse;
function referencePage(title, content = 'reference documentation') {
  return `<html><head><title>${title}</title></head><body><p align="center"><b><font size="5">${title}</font></b></p>${content}</body></html>`;
}
const server = createServer((req, res) => {
  requestCount++;
  const path = new URL(req.url, 'http://localhost').pathname;
  if (path === '/') {
    const ref = mode === 'server' ? 'broken' : mode === 'transient' ? 'transient' : mode === 'reset' ? 'reset' : mode === 'manual-index' ? 'reference' : 'gone';
    res.end(`<a href="reference/${ref}.html">ref</a><a href="reference/ok.html">ok</a>`);
  } else if (path === '/reference/commandindex.html') {
    res.end(mode === 'empty-index' ? '<html>Maintenance</html>' : '<a href="../lib/cmd.html">command</a>');
  } else if (path === '/reference/gone.html') {
    missingAttempts++;
    res.writeHead(mode === 'missing410' ? 410 : 404).end('missing');
  } else if (path === '/reference/broken.html') {
    res.writeHead(503).end('unavailable');
  } else if (path === '/reference/reset.html') {
    req.socket.destroy();
  } else if (path === '/reference/transient.html') {
    if (++transientAttempts === 1) res.writeHead(503).end('try again');
    else res.end(referencePage('Recovered'));
  } else if (path === '/reference/ok.html') {
    res.end(referenceResponse ?? referencePage('Valid reference'));
  } else if (path === '/reference/reference.html') {
    res.end('<html><head><title>Pure Basic Reference Manual</title></head><body><a href="ok.html">Valid reference</a></body></html>');
  } else if (path === '/lib/cmd.html' && mode === 'command-failure') {
    res.writeHead(500).end('broken');
  } else if (path === '/lib/cmd.html' && mode === 'command-bad-page') {
    res.end('<html><head><title>Maintenance</title></head><body>Temporarily unavailable</body></html>');
  } else if (path === '/lib/cmd.html') {
    if (raceTarget) {
      mkdirSync(raceTarget);
      writeFileSync(join(raceTarget, 'main.pb'), 'created during crawl');
      raceTarget = undefined;
    }
    res.end('<html><head><title>cmd</title></head><body>command documentation</body></html>');
  } else {
    res.writeHead(404).end('not found');
  }
});

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}/`;
const previousManifest = JSON.stringify({ kind: 'online', url: base, crawledAt: '2026-11-08T00:00:00Z' });

function crawl(dir, nodeArgs = [], options = ['--base', base]) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...nodeArgs, crawler, dir, ...options], { cwd: root, windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => stdout += chunk);
    child.stderr.setEncoding('utf8').on('data', chunk => stderr += chunk);
    let settled = false;
    let timer;
    const finish = callback => (...args) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      callback(...args);
    };
    child.on('error', finish(reject));
    child.on('close', finish((code, signal) => resolve({ code, signal, stdout, stderr })));
    timer = setTimeout(() => {
      child.kill();
      finish(reject)(new Error('crawler timed out'));
    }, 15000);
  });
}

try {
  const invalidTarget = join(scratch, 'invalid-options');
  mkdirSync(invalidTarget);
  writeFileSync(join(invalidTarget, 'manifest.json'), previousManifest);
  writeFileSync(join(invalidTarget, 'previous.html'), 'previous mirror');
  for (const tail of [[], [''], ['--base', base]]) {
    const invalid = await crawl(invalidTarget, [], ['--base', ...tail]);
    assert.equal(invalid.code, 2, invalid.stdout + invalid.stderr);
    assert.match(invalid.stderr, /--base requires a value/);
    assert.equal(invalid.stdout, '');
    assert.equal(requestCount, 0, 'invalid options started a download');
    assert.equal(readFileSync(join(invalidTarget, 'manifest.json'), 'utf8'), previousManifest);
    assert.equal(readFileSync(join(invalidTarget, 'previous.html'), 'utf8'), 'previous mirror');
    assert.deepEqual(readdirSync(invalidTarget).sort(), ['manifest.json', 'previous.html']);
  }
  for (const unsafe of [root, resolve(root, '..'), resolve(root, '../../..'), join(root, 'tools')]) {
    const result = await crawl(unsafe);
    assert.equal(result.code, 2, result.stderr);
    assert.match(result.stderr, /Refusing to replace/);
  }
  for (const [i, manifest] of [null, '{broken', '{"kind":"another-tool"}'].entries()) {
    const sourceDir = join(scratch, 'source-' + i);
    mkdirSync(sourceDir);
    const source = join(sourceDir, 'main.pb');
    writeFileSync(source, 'original source');
    if (manifest !== null) writeFileSync(join(sourceDir, 'manifest.json'), manifest);
    const refused = await crawl(sourceDir);
    assert.equal(refused.code, 2, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /Refusing to replace/);
    assert.equal(readFileSync(source, 'utf8'), 'original source', 'crawler replaced a source directory');
  }
  const racedTarget = raceTarget = join(scratch, 'created-during-crawl');
  const raced = await crawl(racedTarget);
  assert.equal(raced.code, 1, raced.stdout + raced.stderr);
  assert.match(raced.stderr, /Refusing to replace/);
  assert.equal(readFileSync(join(racedTarget, 'main.pb'), 'utf8'), 'created during crawl');
  const tolerated = join(scratch, 'tolerated');
  mkdirSync(join(tolerated, 'reference'), { recursive: true });
  mkdirSync(join(tolerated, 'oldlib'), { recursive: true });
  writeFileSync(join(tolerated, 'reference', 'gone.html'), 'stale page');
  writeFileSync(join(tolerated, 'oldlib', 'removed.html'), 'obsolete command');
  writeFileSync(join(tolerated, 'manifest.json'), previousManifest);
  missingAttempts = 0;
  const ok = await crawl(tolerated);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(missingAttempts, 1, 'HTTP 404 reference was retried');
  const manifest = JSON.parse(readFileSync(join(tolerated, 'manifest.json'), 'utf8'));
  assert.equal(manifest.kind, 'online');
  assert.equal(manifest.pages, 4, '404 reference counted as a mirrored page');
  assert.equal(manifest.commandPages, 1);
  assert.equal(manifest.referencePages, 2);
  assert.match(ok.stdout, /mirrored 4 pages ->/);
  assert.equal(existsSync(join(tolerated, 'reference', 'gone.html')), false, 'stale copy of a 404 page remains');
  assert.equal(existsSync(join(tolerated, 'oldlib', 'removed.html')), false, 'obsolete command page remains after refresh');

  mode = 'empty-index';
  const beforeEmptyRefresh = readFileSync(join(tolerated, 'manifest.json'));
  const emptyRefresh = await crawl(tolerated);
  assert.equal(emptyRefresh.code, 1, emptyRefresh.stdout + emptyRefresh.stderr);
  assert.match(emptyRefresh.stderr, /No command pages found/);
  assert.deepEqual(readFileSync(join(tolerated, 'manifest.json')), beforeEmptyRefresh);
  assert.equal(readFileSync(join(tolerated, 'lib', 'cmd.html'), 'utf8'), '<html><head><title>cmd</title></head><body>command documentation</body></html>');

  mode = 'missing410';
  const gone410 = join(scratch, 'gone-410');
  mkdirSync(join(gone410, 'reference'), { recursive: true });
  writeFileSync(join(gone410, 'reference', 'gone.html'), 'stale page');
  writeFileSync(join(gone410, 'manifest.json'), previousManifest);
  missingAttempts = 0;
  const tolerated410 = await crawl(gone410);
  assert.equal(tolerated410.code, 0, tolerated410.stderr);
  assert.equal(missingAttempts, 1, 'HTTP 410 reference was retried');
  assert.equal(JSON.parse(readFileSync(join(gone410, 'manifest.json'), 'utf8')).pages, 4, '410 reference counted as a mirrored page');
  assert.match(tolerated410.stdout, /mirrored 4 pages ->/);
  assert.equal(existsSync(join(gone410, 'reference', 'gone.html')), false, 'stale copy of a 410 page remains');

  mode = 'transient';
  const emptyTarget = join(scratch, 'transient-retry');
  mkdirSync(emptyTarget);
  const recovered = await crawl(emptyTarget);
  assert.equal(recovered.code, 0, recovered.stderr);
  assert.equal(transientAttempts, 2, 'transient HTTP 503 was not retried exactly once');
  assert.equal(JSON.parse(readFileSync(join(emptyTarget, 'manifest.json'), 'utf8')).pages, 5, 'recovered reference omitted from page count');
  assert.match(recovered.stdout, /mirrored 5 pages ->/);

  mode = 'server';
  const failed = join(scratch, 'server-failure');
  mkdirSync(failed, { recursive: true });
  writeFileSync(join(failed, 'manifest.json'), previousManifest);
  writeFileSync(join(failed, 'previous.html'), 'previous mirror');
  const serverError = await crawl(failed);
  assert.equal(serverError.code, 1, serverError.stderr);
  assert.match(serverError.stderr, /FAILED 1 reference page\(s\)/);
  assert.match(serverError.stderr, /reference\/broken\.html: HTTP 503/);
  assert.equal(readFileSync(join(failed, 'manifest.json'), 'utf8'), previousManifest, 'failed refresh changed the old manifest');
  assert.equal(readFileSync(join(failed, 'previous.html'), 'utf8'), 'previous mirror', 'failed refresh changed the old mirror');

  mode = 'reset';
  const resetDir = join(scratch, 'connection-reset');
  mkdirSync(resetDir, { recursive: true });
  writeFileSync(join(resetDir, 'manifest.json'), previousManifest);
  const resetError = await crawl(resetDir);
  assert.equal(resetError.code, 1, resetError.stderr);
  assert.match(resetError.stderr, /FAILED 1 reference page\(s\)/);
  assert.match(resetError.stderr, /reference\/reset\.html: fetch failed/);
  assert.equal(readFileSync(join(resetDir, 'manifest.json'), 'utf8'), previousManifest, 'network failure changed the old manifest');

  mode = 'command-failure';
  const commandFailure = join(scratch, 'command-failure');
  mkdirSync(commandFailure, { recursive: true });
  writeFileSync(join(commandFailure, 'manifest.json'), previousManifest);
  writeFileSync(join(commandFailure, 'previous.html'), 'previous mirror');
  const commandError = await crawl(commandFailure);
  assert.equal(commandError.code, 1, commandError.stderr);
  assert.match(commandError.stderr, /FAILED 1 page\(s\):/);
  assert.match(commandError.stderr, /lib\/cmd\.html: HTTP 500/);
  assert.equal(readFileSync(join(commandFailure, 'manifest.json'), 'utf8'), previousManifest, 'failed command refresh changed the old manifest');
  assert.equal(readFileSync(join(commandFailure, 'previous.html'), 'utf8'), 'previous mirror', 'failed command refresh changed the old mirror');

  mode = 'command-bad-page';
  const badCommandPage = join(scratch, 'command-bad-page');
  mkdirSync(badCommandPage, { recursive: true });
  writeFileSync(join(badCommandPage, 'manifest.json'), previousManifest);
  writeFileSync(join(badCommandPage, 'previous.html'), 'previous mirror');
  const badPage = await crawl(badCommandPage);
  assert.equal(badPage.code, 1, badPage.stderr);
  assert.match(badPage.stderr, /FAILED 1 page\(s\):/);
  assert.match(badPage.stderr, /lib\/cmd\.html: expected command page title/);
  assert.equal(readFileSync(join(badCommandPage, 'manifest.json'), 'utf8'), previousManifest, 'HTTP 200 error page replaced the old manifest');
  assert.equal(readFileSync(join(badCommandPage, 'previous.html'), 'utf8'), 'previous mirror', 'HTTP 200 error page replaced the old mirror');

  mode = 'manual-index';
  const manualIndex = join(scratch, 'manual-index');
  const manual = await crawl(manualIndex);
  assert.equal(manual.code, 0, manual.stdout + manual.stderr);
  assert.match(readFileSync(join(manualIndex, 'reference', 'reference.html'), 'utf8'), /Pure Basic Reference Manual/);
  assert.equal(JSON.parse(readFileSync(join(manualIndex, 'manifest.json'), 'utf8')).referencePages, 3);

  mode = 'missing';
  for (const [name, page] of [
    ['maintenance', '<html><head><title>Maintenance</title></head><body>Temporarily unavailable</body></html>'],
    ['empty', '<html><head><title>Valid reference</title></head><body></body></html>'],
    ['titleless', referencePage('Valid reference').replace(/<title>.*?<\/title>/, '')],
    ['mismatched', referencePage('Valid reference').replace('size="5">Valid reference', 'size="5">Wrong heading')],
  ]) {
    referenceResponse = page;
    const target = join(scratch, 'reference-' + name);
    mkdirSync(join(target, 'reference'), { recursive: true });
    writeFileSync(join(target, 'manifest.json'), previousManifest);
    const previousPage = referencePage('Previous reference');
    writeFileSync(join(target, 'reference', 'ok.html'), previousPage);
    const result = await crawl(target);
    assert.equal(result.code, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /reference\/ok\.html: expected PureBasic reference page title and heading/);
    assert.equal(readFileSync(join(target, 'manifest.json'), 'utf8'), previousManifest, 'bad reference replaced the manifest');
    assert.equal(readFileSync(join(target, 'reference', 'ok.html'), 'utf8'), previousPage, 'bad reference replaced the old page');
  }
  referenceResponse = undefined;
  mode = 'missing';
  for (const failRestore of [false, true]) {
    const target = join(scratch, failRestore ? 'rollback-failure' : 'publish-failure');
    mkdirSync(target);
    writeFileSync(join(target, 'manifest.json'), previousManifest);
    writeFileSync(join(target, 'previous.html'), 'previous mirror');
    const fault = join(scratch, 'rename-failure.cjs');
    writeFileSync(fault, `const fs = require('node:fs');
const path = require('node:path');
const rename = fs.renameSync;
const target = ${JSON.stringify(target)};
fs.renameSync = function(from, to) {
  if (path.resolve(to) === target && (${failRestore} || !String(from).endsWith('.previous')))
    throw new Error('simulated publication failure');
  return rename.call(this, from, to);
};
require('node:module').syncBuiltinESMExports();
`);
    const failedPublish = await crawl(target, ['--require', fault]);
    assert.equal(failedPublish.code, 1, failedPublish.stderr);
    assert.match(failedPublish.stderr, /simulated publication failure/);
    const backups = readdirSync(scratch).filter(name => name.startsWith('.' + basename(target) + '-') && name.endsWith('.previous'));
    if (failRestore) {
      assert.equal(backups.length, 1, 'failed rollback lost the backup');
      assert.equal(readFileSync(join(scratch, backups[0], 'previous.html'), 'utf8'), 'previous mirror');
      assert.match(failedPublish.stderr, /Previous mirror remains at/);
    } else {
      assert.deepEqual(backups, []);
      assert.equal(readFileSync(join(target, 'previous.html'), 'utf8'), 'previous mirror', 'failed publication did not restore the old mirror');
    }
  }
  console.log('crawler tests passed (destination protection, 404/410, retries, command/reference validation, manual index, failed-refresh preservation, stale-page cleanup)');
} finally {
  await new Promise(resolve => server.close(resolve));
}
