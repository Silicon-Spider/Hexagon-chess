// tools/tooling-tests.mjs — tests of the project's own tooling:
//   tools/serve.mjs      spawned on a temporary folder: files, MIME types, status codes, error
//                        paths that used to crash it, and its command-line arguments
//   tools/build-lib.mjs  the single-file bundler on the real web/ and on crafted module trees,
//                        and the lookup of the wasm that cargo built (with a redirected target dir)
//
// Zero dependencies.  usage: node tools/tooling-tests.mjs [--filter <text>]
// Writes only to a folder in the OS temp dir, which it removes. Exit code 0 when every check passes.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { compileWasm, wasmArtifactPath, singleFileHtml, escapeScript, escapeStyle } from './build-lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVE = path.join(ROOT, 'tools', 'serve.mjs');
const argv = process.argv.slice(2);
const FILTER = argv.includes('--filter') ? argv[argv.indexOf('--filter') + 1] || '' : '';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hexchess-tooling-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class Checker {
  constructor() { this.count = 0; this.failures = []; }
  ok(cond, what, detail = '') {
    this.count++;
    if (!cond) this.failures.push(`${what}${detail ? ` — ${detail}` : ''}`);
    return !!cond;
  }
  eq(actual, expected, what) {
    return this.ok(JSON.stringify(actual) === JSON.stringify(expected), what, `got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
  throws(fn, re, what) {
    try {
      fn();
    } catch (e) {
      return this.ok(re.test(e.message), what, `threw "${e.message}", expected ${re}`);
    }
    return this.ok(false, what, `did not throw, expected ${re}`);
  }
  noThrow(fn, what) {
    try {
      return fn();
    } catch (e) {
      this.ok(false, what, `threw "${e.message}"`);
      return undefined;
    }
  }
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// ---------------------------------------------------------------------------------------
// Dev server helpers

const SITE = path.join(TMP, 'site');
const FILES = {
  'index.html': '<!doctype html><title>t</title>\n',
  'app.js': 'export const x = 1;\n',
  'sub/engine.wasm': Buffer.from(Array.from({ length: 1024 }, (_, i) => i & 255)),
  'empty.txt': '',
  'data.bin2': 'opaque',
  'locked.txt': 'locked content\n',
};
for (const [name, content] of Object.entries(FILES)) {
  fs.mkdirSync(path.dirname(path.join(SITE, name)), { recursive: true });
  fs.writeFileSync(path.join(SITE, name), content);
}
fs.writeFileSync(path.join(TMP, 'outside.txt'), 'outside the served folder');

/** Starts tools/serve.mjs on a free port (--port 0) and resolves once it has printed its URL. */
function startServer(dir = SITE) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [SERVE, '--port', '0', '--dir', dir], { stdio: ['ignore', 'pipe', 'pipe'] });
    const srv = { proc, port: 0, stdout: '', stderr: '', exitCode: undefined };
    srv.exited = new Promise((done) => proc.on('exit', (code) => { srv.exitCode = code; done(code); }));
    proc.stderr.on('data', (d) => { srv.stderr += d; });
    proc.stdout.on('data', (d) => {
      srv.stdout += d;
      const m = /http:\/\/localhost:(\d+)\//.exec(srv.stdout);
      if (m && !srv.port) { srv.port = Number(m[1]); resolve(srv); }
    });
    srv.exited.then((code) => reject(new Error(`serve.mjs exited with ${code} before listening: ${srv.stderr}`)));
    setTimeout(() => reject(new Error('serve.mjs did not print its URL within 10 s')), 10000).unref();
  });
}

async function stopServer(srv) {
  if (srv.exitCode === undefined) {
    srv.proc.kill();
    await srv.exited;
  }
}

/** One raw HTTP request (no URL normalisation by a client library). */
function request(port, method, urlPath, { onFirstChunk, timeoutMs = 10000, agent = false } = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, agent }, (res) => {
      const chunks = [];
      res.on('data', (c) => {
        if (onFirstChunk && !chunks.length) onFirstChunk(req, res);
        chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', (e) => resolve({ error: e.code || e.message }));
      res.on('close', () => resolve({ error: 'closed before the end' })); // no effect after 'end'
    });
    req.on('error', (e) => resolve({ error: e.code || e.message }));
    req.on('close', () => resolve({ error: 'closed without a response' }));
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
    req.end();
  });
}

async function alive(c, srv, what) {
  const r = await request(srv.port, 'GET', '/');
  c.ok(r.status === 200 && srv.exitCode === undefined, `${what}: the server still answers GET /`, r.error || `status ${r.status}, exit ${srv.exitCode}, stderr: ${srv.stderr.trim()}`);
}

// ---------------------------------------------------------------------------------------
// Dev server

test('serve: files, MIME types and status codes', async (c) => {
  const srv = await startServer();
  try {
    c.ok(srv.port > 0, '--port 0 prints the real port', srv.stdout.trim());
    let r = await request(srv.port, 'GET', '/');
    c.eq([r.status, r.headers['content-type'], String(r.body)], [200, 'text/html; charset=utf-8', FILES['index.html']], 'GET / serves index.html');
    r = await request(srv.port, 'GET', '/app.js');
    c.eq([r.status, r.headers['content-type']], [200, 'text/javascript; charset=utf-8'], 'GET /app.js');
    r = await request(srv.port, 'GET', '/sub/engine.wasm');
    c.eq([r.status, r.headers['content-type'], r.headers['content-length']], [200, 'application/wasm', '1024'], 'GET .wasm: status, MIME, length');
    c.ok(r.body && r.body.equals(FILES['sub/engine.wasm']), 'GET .wasm: the bytes are identical');
    r = await request(srv.port, 'HEAD', '/sub/engine.wasm');
    c.eq([r.status, r.headers['content-length'], r.body && r.body.length], [200, '1024', 0], 'HEAD .wasm: length header, no body');
    r = await request(srv.port, 'GET', '/empty.txt');
    c.eq([r.status, r.headers['content-length'], r.body && r.body.length], [200, '0', 0], 'GET of an empty file');
    r = await request(srv.port, 'GET', '/data.bin2');
    c.eq([r.status, r.headers['content-type']], [200, 'application/octet-stream'], 'unknown extension → application/octet-stream');
    c.eq((await request(srv.port, 'GET', '/missing.js')).status, 404, 'missing file → 404');
    c.eq((await request(srv.port, 'GET', '/sub')).status, 404, 'directory → 404');
    c.eq((await request(srv.port, 'GET', '/sub/')).status, 404, 'directory without index.html → 404');
    c.eq((await request(srv.port, 'GET', '/%ZZ')).status, 400, 'malformed escape → 400');
    c.eq((await request(srv.port, 'GET', '/..%2foutside.txt')).status, 403, 'encoded ../ outside the folder → 403');
    r = await request(srv.port, 'GET', '/..%5coutside.txt');
    c.ok(r.status === 403 || r.status === 404, 'encoded ..\\ outside the folder is not served', `status ${r.status}`);
    await alive(c, srv, 'after the status-code probes');
  } finally {
    await stopServer(srv);
  }
});

test('serve: a NUL byte in the path gets 400 and the server keeps running', async (c) => {
  const srv = await startServer();
  try {
    for (const [method, p] of [['GET', '/%00'], ['GET', '/index.html%00.js'], ['HEAD', '/%00'], ['GET', '/sub/%00/x']]) {
      const r = await request(srv.port, method, p);
      c.ok(r.status === 400, `${method} ${p} → 400`, r.error || `status ${r.status}`);
    }
    c.eq((await request(srv.port, 'GET', '/?q=%00')).status, 200, 'a NUL in the query string is ignored');
    await alive(c, srv, 'after the NUL probes');
  } finally {
    await stopServer(srv);
  }
});

/** Holds `file` so that it can be stat'ed but not opened; resolves to a release function, or null. */
async function lockFile(file) {
  if (process.platform !== 'win32') {
    fs.chmodSync(file, 0o000);
    try {
      fs.closeSync(fs.openSync(file, 'r')); // running as root: permissions do not lock anything
      fs.chmodSync(file, 0o644);
      return null;
    } catch {
      return async () => fs.chmodSync(file, 0o644);
    }
  }
  const quoted = file.replace(/'/g, "''");
  const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `$f = [System.IO.File]::Open('${quoted}', 'Open', 'Read', 'None'); [Console]::Out.WriteLine('locked'); [Console]::Out.Flush(); [void][Console]::In.ReadLine(); $f.Close()`],
  { stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = new Promise((done) => { ps.on('exit', done); ps.on('error', done); });
  const locked = await new Promise((resolve) => {
    let out = '';
    ps.stdout.on('data', (d) => { out += d; if (out.includes('locked')) resolve(true); });
    exited.then(() => resolve(false));
    setTimeout(() => resolve(false), 15000).unref();
  });
  const release = async () => { ps.stdin.end('\n'); await exited; };
  if (!locked) { ps.kill(); await exited; return null; }
  return release;
}

test('serve: a file that can be stat\'ed but not opened gets an error status, not a crash', async (c) => {
  const file = path.join(SITE, 'locked.txt');
  const srv = await startServer();
  let release = null;
  try {
    release = await lockFile(file);
    if (!release) { console.log('       (skipped: could not lock a file on this system)'); return; }
    c.ok(fs.statSync(file).isFile(), 'precondition: the locked file can be stat\'ed');
    const expected = process.platform === 'win32' ? 503 : 403;
    let r = await request(srv.port, 'GET', '/locked.txt');
    c.ok(r.status === expected, `GET of the locked file → ${expected}`, r.error || `status ${r.status}`);
    if (expected === 503) c.eq(r.headers && r.headers['retry-after'], '1', '503 carries Retry-After');
    r = await request(srv.port, 'HEAD', '/locked.txt');
    c.ok(r.status === expected, `HEAD of the locked file → ${expected} (not a misleading 200)`, r.error || `status ${r.status}`);
    await alive(c, srv, 'after the locked-file requests');
  } finally {
    if (release) await release();
    await stopServer(srv);
  }
  c.ok(!/EBUSY|EACCES|Emitted 'error'/.test(srv.stderr), 'no unhandled stream error on stderr', srv.stderr.trim());
});

test('serve: an aborted download releases the file', async (c) => {
  const big = path.join(SITE, 'big.bin');
  fs.writeFileSync(big, Buffer.alloc(16 * 1024 * 1024, 7));
  const srv = await startServer();
  try {
    const r = await request(srv.port, 'GET', '/big.bin', { onFirstChunk: (req) => req.destroy() });
    c.ok(r.error, 'the client aborted mid-body', JSON.stringify(r.status));
    // On Windows, replacing a file fails while any process has it open; elsewhere this always passes.
    const replacement = path.join(TMP, 'big-replacement.bin');
    let replaced = false;
    for (let i = 0; i < 40 && !replaced; i++) {
      fs.writeFileSync(replacement, 'x');
      try {
        fs.renameSync(replacement, big);
        replaced = true;
      } catch {
        await sleep(100);
      }
    }
    c.ok(replaced, 'the server closed the file within 4 s of the abort');
    await alive(c, srv, 'after the aborted download');
  } finally {
    await stopServer(srv);
    fs.rmSync(big, { force: true });
  }
});

test('serve: a file that shrinks while it is sent ends the connection instead of hanging', async (c) => {
  const big = path.join(SITE, 'shrinking.bin');
  fs.writeFileSync(big, Buffer.alloc(16 * 1024 * 1024, 7));
  const srv = await startServer();
  const agent = new http.Agent({ keepAlive: true }); // as browsers do: the connection outlives the response
  try {
    const t = performance.now();
    const r = await request(srv.port, 'GET', '/shrinking.bin', {
      agent,
      timeoutMs: 4000,
      onFirstChunk: (req, res) => { res.pause(); fs.truncateSync(big, 1000); res.resume(); },
    });
    c.ok(r.error && r.error !== 'TIMEOUT', 'the client sees a failed download', r.error || `status ${r.status}, ${r.body && r.body.length} bytes`);
    c.ok(performance.now() - t < 3000, 'promptly, without waiting for bytes that never come', `${(performance.now() - t).toFixed(0)} ms`);
    await alive(c, srv, 'after the shrinking file');
  } finally {
    agent.destroy();
    await stopServer(srv);
    fs.rmSync(big, { force: true });
  }
});

test('serve: command-line arguments', (c) => {
  const run = (...args) => spawnSync(process.execPath, [SERVE, ...args], { encoding: 'utf8', timeout: 8000 });
  for (const [args, re] of [
    [['--port', 'abc'], /invalid port "abc"/],
    [['--port', '70000'], /invalid port "70000"/],
    [['--port', '-1'], /invalid port "-1"/],
    [['--port', '0', '--dir', path.join(TMP, 'no-such-folder')], /not a folder: /],
    [['--port', '0', '--dir', path.join(SITE, 'index.html')], /not a folder: /],
  ]) {
    const r = run(...args);
    c.ok(r.status === 1 && re.test(r.stderr) && /usage: node tools\/serve\.mjs/.test(r.stderr) && !/\n\s+at /.test(r.stderr),
      `${args.join(' ')} → a one-line error and exit code 1`, `status ${r.status}, stderr: ${(r.stderr || '').trim()}`);
  }
});

// ---------------------------------------------------------------------------------------
// Bundler helpers

const START = "\nif (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();\n";
const INDEX = '<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body>\n<script type="module" src="js/main.js"></script>\n</body></html>\n';
let treeCount = 0;

/** Writes a web/ tree (index.html, style.css, js/…) into the temp folder and returns its path. */
function tree(js, { css = 'body { margin: 0; }\n', worker = 'self.onmessage = function () {};\n' } = {}) {
  const dir = path.join(TMP, `tree${++treeCount}`);
  fs.mkdirSync(path.join(dir, 'js'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), INDEX);
  fs.writeFileSync(path.join(dir, 'style.css'), css);
  fs.writeFileSync(path.join(dir, 'js', 'ai-worker.js'), worker);
  for (const [name, text] of Object.entries(js)) fs.writeFileSync(path.join(dir, 'js', name), text);
  return dir;
}

const WASM = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
const build = (dir) => singleFileHtml(dir, WASM);

/** Runs a bundled app with document.readyState 'complete' (so start() runs) and returns globalThis.out. */
function runApp(code) {
  const sandbox = { document: { readyState: 'complete', addEventListener() {} } };
  vm.runInNewContext(code, sandbox, { timeout: 5000 });
  return sandbox.out;
}

// ---------------------------------------------------------------------------------------
// Bundler

test('bundler: the real app (web/) bundles, compiles and loads its modules', (c) => {
  const wasm = fs.readFileSync(path.join(ROOT, 'web', 'hexchess.wasm'));
  const res = c.noThrow(() => singleFileHtml(path.join(ROOT, 'web'), wasm), 'singleFileHtml(web/) succeeds');
  if (!res) return;
  const { html, files } = res;
  c.ok(files[files.length - 1] === 'main.js' && files.includes('engine.js'), 'main.js is bundled last, after its imports', files.join(', '));
  c.ok(!/<script[^>]*type=["']module/i.test(html) && !/<link[^>]*stylesheet/i.test(html), 'no module script or stylesheet link remains');
  c.ok(/<script type="text\/plain" id="ai-worker-src">/.test(html), 'the worker source is embedded');
  const m = /__HEXCHESS_WASM_B64__ = "([A-Za-z0-9+/=]+)"/.exec(html);
  c.ok(m && Buffer.from(m[1], 'base64').equals(wasm), 'the embedded wasm is identical to web/hexchess.wasm');
  c.eq((html.match(/<\/script/gi) || []).length, (html.match(/<script\b/gi) || []).length, 'every "</script" closes one of the page\'s own script elements');
  c.eq((html.match(/<\/style/gi) || []).length, (html.match(/<style\b/gi) || []).length, 'every "</style" closes one of the page\'s own style elements');
});

test('bundler: comments and literals neither hide nor invent imports and exports', (c) => {
  const lib = [
    '/*',
    "export function oldHelper() { return 'old'; }",
    "import { gone } from './gone.js';",
    '*/',
    'export const doc = `',
    'export const answer = 42;',
    "import { nope } from './nope.js';",
    '`;',
    "export function esc(s) { return s.replace(/\"/g, '&quot;').replace(/'/g, '&#39;'); }",
    'const slashStar = /\\/\\*/; const half = 10 / 2 / 1; let i = 0; i++ / 2;',
    'const nested = `${`${"}"}`}` + `${{ a: 1 }.a}`;',
    '// a comment that mentions import.meta and export const fake = 1;',
    'export function after() { return [half, nested, slashStar.source]; }',
  ].join('\n');
  const main = "import { doc, esc, after } from './lib.js';\nfunction start() { globalThis.out = { doc, esc: esc('\"\\''), after: after() }; }" + START;
  const res = c.noThrow(() => build(tree({ 'lib.js': lib, 'main.js': main })), 'the tree builds');
  if (!res) return;
  const out = c.noThrow(() => runApp(res.code), 'the bundle runs');
  if (!out) return;
  c.eq(out.doc, "\nexport const answer = 42;\nimport { nope } from './nope.js';\n", 'template text is kept verbatim');
  c.eq(out.esc, '&quot;&#39;', 'regex literals containing quotes do not derail the scanner');
  c.eq(out.after, [5, '}1', '\\/\\*'], 'declarations after the tricky lines are still found');
  c.ok(!/__mod_gone|__mod_nope/.test(res.code) && !/return \{[^}]*\b(oldHelper|answer|fake)\b/.test(res.code), 'no phantom import or export');
  // CRLF line endings and a byte-order mark.
  const crlf = build(tree({ 'lib.js': '﻿export const v = 7;\r\n', 'main.js': "﻿import { v } from './lib.js';\r\nfunction start() { globalThis.out = v; }" + START.replace(/\n/g, '\r\n') }));
  c.eq(runApp(crlf.code), 7, 'CRLF and BOM');
});

test('bundler: export forms outside docs/SPEC.md §8.1 are refused', (c) => {
  for (const line of ['export let n = 1;', 'export var n = 1;', 'export const { n } = { n: 1 };', 'export const [n] = [1];',
    'export default 1;', 'const n = 1;\nexport { n };', "export * from './x.js';"]) {
    c.throws(() => build(tree({ 'lib.js': line, 'main.js': "import { n } from './lib.js';\nfunction start() {}" + START })),
      /lib\.js:\d+: unsupported export form/, `refused: ${line.replace(/\n/g, ' ')}`);
  }
  const gens = 'export function *g1() { yield 1; }\nexport function*g2() { yield 2; }\nexport async function *g3() {}\nexport async function g4() {}\nexport class K {}';
  const main = "import { g1, g2, g3, g4, K } from './lib.js';\nfunction start() { globalThis.out = [...g1(), ...g2(), typeof g3, typeof g4, typeof K]; }" + START;
  const res = c.noThrow(() => build(tree({ 'lib.js': gens, 'main.js': main })), 'generator, async and class exports build');
  if (res) c.eq(runApp(res.code), [1, 2, 'function', 'function', 'function'], 'generator, async and class exports work');
  c.throws(() => build(tree({ 'lib.js': 'export const P = 1, Q = 2;', 'main.js': "import { Q } from './lib.js';\nfunction start() {}" + START })),
    /does not export.*SPEC\.md §8\.1/, 'a second declarator is reported with a pointer to the conventions');
});

test('bundler: a broken bundle is a build error that names the module line', (c) => {
  const main = (imp) => `import { ${imp} } from './lib.js';\nfunction start() {}${START}`;
  c.throws(() => build(tree({ 'lib.js': 'export const a = 1;\nconst x = 1; export const y = 2;', 'main.js': main('a') })),
    /does not compile.*\(lib\.js:2\).*Unexpected token 'export'/, 'an export after other code on its line');
  c.throws(() => build(tree({ 'lib.js': 'export const a = 1;\n\nawait Promise.resolve();', 'main.js': main('a') })),
    /does not compile.*\(lib\.js:3\)/, 'top-level await');
  c.throws(() => build(tree({ 'lib.js': 'export function a() { return import.meta.url; }', 'main.js': main('a') })),
    /does not compile.*\(lib\.js:1\).*import\.meta/, 'import.meta');
  c.throws(() => build(tree({ 'lib.js': 'export const a = 1;\nexport const b = notDefinedAnywhere.x;', 'main.js': main('a') })),
    /fails while its modules load \(lib\.js:2\): ReferenceError/, 'a module that throws while loading');
  c.throws(() => build(tree({ 'main.js': 'function start() {}\n' })), /DOMContentLoaded/, 'main.js without the start-up line');
  c.throws(() => build(tree({ 'main.js': 'function start() {}' + START }, { worker: 'self.onmessage = function () {\n  return import.meta;\n};\n' })),
    /ai-worker\.js does not compile.*\(ai-worker\.js:2\)/, 'a worker that does not compile as a classic script');
});

test('bundler: escaping for the inline <script> and <style> elements', (c) => {
  const lib = [
    "export const isComment = /^<!--/u.test('<!-- x');",
    "export const closers = '</SCRIPT>' + \"</script>\" + `<!--${1}--> </Script>`;",
  ].join('\n');
  const main = "import { isComment, closers } from './lib.js';\nfunction start() { globalThis.out = [isComment, closers]; }" + START;
  const css = 'h1::after { content: "</style><h1 id=injected>"; }\n/* </STYLE> in a comment */\n';
  const worker = "var re = /^<!--/u; var s = '</script>';\nself.onmessage = function () {};\n";
  const res = c.noThrow(() => build(tree({ 'lib.js': lib, 'main.js': main }, { css, worker })), 'the tree builds');
  if (res) {
    c.eq(runApp(res.code), [true, '</SCRIPT></script><!--1--> </Script>'], 'u-flag regex and string values survive escaping, case included');
    c.eq((res.html.match(/<\/script/gi) || []).length, 3, 'only the 3 real closing </script> tags remain');
    c.ok(!/<!--/.test(res.html), 'no "<!--" remains in any inline script');
    c.eq((res.html.match(/<\/style/gi) || []).length, 1, 'only the real closing </style> tag remains');
    c.ok(res.html.includes('content: "<\\/style><h1 id=injected>"') && res.html.includes('<\\/STYLE>'), 'CSS keeps the text as a CSS escape');
    const w = /id="ai-worker-src">([\s\S]*?)<\/script>/.exec(res.html);
    c.ok(w && c.noThrow(() => new vm.Script(w[1]), 'the embedded worker compiles') !== undefined, 'the embedded worker text compiles');
  }
  c.eq(escapeScript("a</script b</SCRIPT c<!-- d"), 'a\\x3C/script b\\x3C/SCRIPT c\\x3C!-- d', 'escapeScript');
  c.eq(escapeStyle('a</style b</STYLE'), 'a<\\/style b<\\/STYLE', 'escapeStyle');
  c.throws(() => build(tree({ 'main.js': 'const raw = String.raw`</script>`;\nfunction start() {}' + START })),
    /main\.js:1: .*tagged template/, 'a tagged template containing </script is refused');
  c.throws(() => build(tree({ 'main.js': 'function start() {}' + START }, { worker: 'var t = String.raw`\n<!-- x`;\n' })),
    /ai-worker\.js:2: .*tagged template/, 'the same in the worker');
  const plain = c.noThrow(() => build(tree({ 'main.js': 'const html = `\n<!-- note -->\n`;\nfunction start() { globalThis.out = html; }' + START })), 'an untagged template with <!-- builds');
  if (plain) c.eq(runApp(plain.code), '\n<!-- note -->\n', 'and keeps its value');
});

test('bundler: module identifiers are distinct', (c) => {
  const res = c.noThrow(() => build(tree({
    'a-b.js': "export const v = 'dash';",
    'a_b.js': "export const w = 'underscore';",
    'main.js': "import { v } from './a-b.js';\nimport { w } from './a_b.js';\nfunction start() { globalThis.out = `${v} ${w}`; }" + START,
  })), 'a-b.js and a_b.js build together');
  if (res) c.eq(runApp(res.code), 'dash underscore', 'and each keeps its own exports');
});

// ---------------------------------------------------------------------------------------
// Build

test('build: the wasm path comes from cargo, not from a guess', (c) => {
  const msg = (o) => JSON.stringify(o);
  const lines = [
    'not json',
    msg({ reason: 'compiler-artifact', target: { name: 'build-script-build' }, filenames: ['/x/build-script.exe'] }),
    msg({ reason: 'compiler-artifact', target: { name: 'hexchess_engine' }, filenames: ['/t/wasm32-unknown-unknown/release/hexchess_engine.wasm', '/t/libhexchess_engine.rlib'], fresh: true }),
    msg({ reason: 'build-finished', success: true }),
  ];
  c.eq(wasmArtifactPath(lines.join('\r\n')), '/t/wasm32-unknown-unknown/release/hexchess_engine.wasm', 'the engine\'s .wasm is picked from the messages');
  c.throws(() => wasmArtifactPath(lines[3]), /reported 0 \.wasm files/, 'no artifact message is an error');
  // A real build with the target directory moved elsewhere (as CARGO_TARGET_DIR or build.target-dir do).
  const target = path.join(TMP, 'cargo-target');
  const res = c.noThrow(() => compileWasm(path.join(ROOT, 'engine'), { env: { ...process.env, CARGO_TARGET_DIR: target }, quiet: true }), 'cargo build with CARGO_TARGET_DIR');
  if (!res) return;
  c.ok(path.resolve(res.artifact).startsWith(target + path.sep), 'the artifact is taken from the redirected target directory', res.artifact);
  c.ok(res.bytes.equals(fs.readFileSync(res.artifact)), 'the returned bytes are that file');
  c.eq(res.imports, ['env.now_ms'], 'its only import is env.now_ms');
});

// ---------------------------------------------------------------------------------------

const t0 = performance.now();
let failed = 0;
let ran = 0;
let checks = 0;
console.log('tooling tests: tools/serve.mjs, tools/build-lib.mjs');
try {
  for (const t of tests) {
    if (FILTER && !t.name.includes(FILTER)) continue;
    ran++;
    const c = new Checker();
    const start = performance.now();
    try {
      await t.fn(c);
    } catch (e) {
      c.failures.push(`threw: ${e && e.stack ? e.stack : e}`);
    }
    checks += c.count;
    const ok = c.failures.length === 0;
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${t.name}  [${c.count} checks, ${(performance.now() - start).toFixed(0)} ms]`);
    for (const f of c.failures) console.log(`       - ${f}`);
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
console.log(`\n${ran - failed}/${ran} tests passed, ${checks} checks, ${((performance.now() - t0) / 1000).toFixed(1)} s`);
process.exit(failed ? 1 : 0);
