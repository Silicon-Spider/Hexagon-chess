// The work behind tools/build.mjs, kept free of side effects so tools/tooling-tests.mjs can
// import it:
//   compileWasm(engineDir)        cargo build of the engine for wasm32, returns the module bytes
//   singleFileHtml(webDir, wasm)  the single-file page: inline CSS, ES modules bundled into one
//                                 classic script, the AI worker source and the wasm as base64
// The bundler only understands the module conventions of docs/SPEC.md §8.1.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

// ---------------------------------------------------------------------------------------
// Engine

/**
 * Builds the engine for wasm32 and returns { artifact, bytes, imports }. The artifact path comes
 * from cargo's own JSON messages: CARGO_TARGET_DIR, CARGO_BUILD_TARGET_DIR or build.target-dir in a
 * cargo config move the output out of engine/target, and copying a guessed path would ship a stale
 * engine. Throws unless the module's only import is env.now_ms (docs/SPEC.md §0).
 */
export function compileWasm(engineDir, { env = process.env, quiet = false } = {}) {
  const stdout = execFileSync(
    'cargo',
    ['build', '--release', '--target', 'wasm32-unknown-unknown', '--message-format=json-render-diagnostics'],
    { cwd: engineDir, env, stdio: ['inherit', 'pipe', quiet ? 'pipe' : 'inherit'], encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  );
  const artifact = wasmArtifactPath(stdout);
  const bytes = fs.readFileSync(artifact);
  const mod = new WebAssembly.Module(bytes);
  const imports = WebAssembly.Module.imports(mod).map((i) => `${i.module}.${i.name}`);
  const bad = imports.filter((i) => i !== 'env.now_ms');
  if (bad.length) throw new Error(`unexpected wasm imports: ${bad.join(', ')}`);
  return { artifact, bytes, imports };
}

/** The .wasm file that cargo's JSON messages (one per line of `stdout`) report for the engine crate. */
export function wasmArtifactPath(stdout) {
  const found = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.reason === 'compiler-artifact' && msg.target && msg.target.name === 'hexchess_engine') {
      found.push(...(msg.filenames || []).filter((f) => f.endsWith('.wasm')));
    }
  }
  if (found.length !== 1) {
    throw new Error(`cargo reported ${found.length} .wasm files for hexchess_engine (expected exactly 1)${found.length ? `: ${found.join(', ')}` : ''}`);
  }
  return found[0];
}

// ---------------------------------------------------------------------------------------
// A JavaScript lexer, just precise enough for the bundler.

// Words after which '/' starts a regular expression and '`' an untagged template.
const OPERATOR_WORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
const isWordChar = (c) => /[\w$]/.test(c);

/**
 * Scans JavaScript source and returns
 *  - top[k]: whether physical line k (as split by /\r?\n/) starts in top-level code: not inside a
 *    comment, string, template literal (or one of its ${…} parts) or regular expression, and outside
 *    every ( [ {. Import and export declarations can only start on such lines.
 *  - rawHazards: 1-based numbers of the lines where "</script" or "<!--" occurs inside a tagged
 *    template literal. A tag such as String.raw sees the template's raw text, so escapeScript cannot
 *    rewrite those safely.
 * Like most small lexers it decides whether '/' divides or starts a regex from the token before it.
 * The compile and smoke checks in singleFileHtml turn the rare misreading into a build error.
 */
export function scanJs(text) {
  const top = [true];
  const rawHazards = [];
  let line = 1;
  let state = 'code'; // code | line | block | sq | dq | tmpl | regex
  let depth = 0; // open ( [ {
  const tmpls = []; // open template literals, innermost last: { tagged, exprDepth (-1 outside ${…}) }
  let inClass = false; // inside [...] of a regex
  let last = ''; // last significant code character
  let word = ''; // identifier or keyword ending at `last`
  let afterDot = false; // `word` follows a '.', so it is a property name, not a keyword
  // True when the previous token ends an operand: then '/' divides and '`' starts a tagged template.
  const operandBefore = () => /[\w$)\]}]/.test(last) && (afterDot || !OPERATOR_WORDS.has(word));
  const endLiteral = () => { state = 'code'; last = ')'; word = ''; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\n') {
      line++;
      if (state === 'line') state = 'code';
      top.push(state === 'code' && depth === 0 && tmpls.length === 0);
      continue;
    }
    if (c === '\\' && (state === 'sq' || state === 'dq' || state === 'tmpl' || state === 'regex')) {
      if (text[i + 1] !== '\n') i++; // skip the escaped character, but keep counting lines
      continue;
    }
    switch (state) {
      case 'line':
        break;
      case 'block':
        if (c === '*' && text[i + 1] === '/') { state = 'code'; i++; }
        break;
      case 'sq':
      case 'dq':
        if (c === (state === 'sq' ? "'" : '"')) endLiteral();
        break;
      case 'tmpl': {
        const t = tmpls[tmpls.length - 1];
        if (c === '`') {
          tmpls.pop();
          endLiteral();
        } else if (c === '$' && text[i + 1] === '{') {
          t.exprDepth = depth;
          state = 'code';
          last = '{';
          word = '';
          i++;
        } else if (c === '<' && t.tagged && /^<(?:\/script|!--)/i.test(text.slice(i, i + 8))) {
          rawHazards.push(line);
        }
        break;
      }
      case 'regex':
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
          while (isWordChar(text[i + 1] || '')) i++; // flags
          endLiteral();
        }
        break;
      default: { // code
        const n = text[i + 1];
        if (c === '/' && n === '/') { state = 'line'; i++; }
        else if (c === '/' && n === '*') { state = 'block'; i++; }
        else if (c === "'") state = 'sq';
        else if (c === '"') state = 'dq';
        else if (c === '`') { tmpls.push({ tagged: operandBefore(), exprDepth: -1 }); state = 'tmpl'; }
        else if (c === '/' && !operandBefore()) { state = 'regex'; inClass = false; }
        else if (c === '}' && tmpls.length && tmpls[tmpls.length - 1].exprDepth === depth) {
          tmpls[tmpls.length - 1].exprDepth = -1; // end of a ${…}: back into the template text
          state = 'tmpl';
        } else {
          if (c === '(' || c === '[' || c === '{') depth++;
          else if (c === ')' || c === ']' || c === '}') depth--;
          if (isWordChar(c)) {
            if (!isWordChar(text[i - 1] || '')) { afterDot = last === '.'; word = ''; }
            word += c;
            last = c;
          } else if (!/\s/.test(c)) {
            // A postfix ++ or -- ends an operand, as in `i++ / 2`.
            last = (c === '+' || c === '-') && text[i - 1] === c ? ')' : c;
            word = '';
          }
        }
      }
    }
  }
  return { top, rawHazards };
}

function assertNoRawHazards(text, file) {
  const { rawHazards } = scanJs(text);
  if (rawHazards.length) {
    throw new Error(`${file}:${rawHazards[0]}: "</script" or "<!--" inside a tagged template literal cannot be escaped `
      + "for the inline <script> (a tag such as String.raw would see the escape); build it from parts, e.g. ${'<'}/script");
  }
}

// ---------------------------------------------------------------------------------------
// Minimal ES-module bundler for the conventions in docs/SPEC.md §8.1.

const IMPORT_RE = /^\s*import\s*\{([^}]*)\}\s*from\s*['"]\.\/([\w.-]+\.js)['"]\s*;?\s*$/;
const ANY_IMPORT_RE = /^\s*import[\s{*'"]/;
// export function f / export async function f / export function* g / export class C / export const X
const EXPORT_DECL_RE = /^(\s*)export\s+((?:async\s+)?function(?:\s*\*\s*|\s+)([A-Za-z_$][\w$]*)|class\s+([A-Za-z_$][\w$]*)|const\s+([A-Za-z_$][\w$]*))/;

function parseModule(jsDir, file) {
  const text = fs.readFileSync(path.join(jsDir, file), 'utf8');
  const lines = text.split(/\r?\n/);
  const { top } = scanJs(text);
  if (top.length !== lines.length) throw new Error(`${file}: internal error: the line scanner is out of step`);
  assertNoRawHazards(text, file);
  const deps = [];
  const exportsList = [];
  const out = [];
  for (let k = 0; k < lines.length; k++) {
    const line = lines[k];
    if (!top[k]) { // inside a comment, string, template literal, regex or block: not a declaration
      out.push(line);
      continue;
    }
    const im = line.match(IMPORT_RE);
    if (im) {
      const names = im[1].split(',').map((s) => s.trim()).filter(Boolean);
      for (const n of names) {
        if (/\s/.test(n)) throw new Error(`${file}:${k + 1}: import aliases are not supported: "${n}"`);
      }
      deps.push({ file: im[2], names });
      out.push(''); // keep line numbers stable
      continue;
    }
    if (ANY_IMPORT_RE.test(line) && !/^\s*import\s*\(/.test(line)) {
      throw new Error(`${file}:${k + 1}: unsupported import form: ${line.trim()}`);
    }
    const ex = line.match(EXPORT_DECL_RE);
    if (ex) {
      exportsList.push(ex[3] || ex[4] || ex[5]);
      out.push(line.replace(EXPORT_DECL_RE, '$1$2'));
      continue;
    }
    if (/^\s*export\b/.test(line)) {
      // export default / { … } / * / let / var / const { … } would be lost or mistranslated.
      throw new Error(`${file}:${k + 1}: unsupported export form (docs/SPEC.md §8.1 allows only `
        + `export function NAME, export class NAME and export const NAME): ${line.trim()}`);
    }
    out.push(line);
  }
  return { file, deps, exports: exportsList, body: out.join('\n') };
}

/**
 * Bundles `entry` and every module it imports (from `jsDir`) into one classic script. Returns
 * { code, files, where }, where where(n) maps line n of `code` back to { file, line } of the module
 * source (null for the bundler's own lines).
 */
export function bundleModules(jsDir, entry) {
  const modules = new Map();
  const order = [];
  const visiting = new Set();
  function visit(file) {
    if (modules.has(file)) return;
    if (visiting.has(file)) throw new Error(`circular import involving ${file}`);
    visiting.add(file);
    const m = parseModule(jsDir, file);
    for (const d of m.deps) visit(d.file);
    visiting.delete(file);
    modules.set(file, m);
    order.push(file);
  }
  visit(entry);
  // One distinct identifier per module: a-b.js and a_b.js would otherwise both be __mod_a_b.
  const idents = new Map();
  for (const f of order) {
    const base = '__mod_' + f.replace(/\.js$/, '').replace(/[^\w$]/g, '_');
    let id = base;
    for (let n = 2; [...idents.values()].includes(id); n++) id = `${base}_${n}`;
    idents.set(f, id);
  }
  const ident = (f) => idents.get(f);
  const newlines = (s) => s.split('\n').length - 1;
  const parts = ['"use strict";'];
  const ranges = []; // { file, start, end }: bundle lines (1-based) holding each module body
  let nextLine = 1; // bundle line where the next part starts
  for (const f of order) {
    const m = modules.get(f);
    for (const d of m.deps) {
      const dm = modules.get(d.file);
      for (const n of d.names) {
        if (!dm.exports.includes(n)) {
          throw new Error(`${f} imports "${n}" which ${d.file} does not export (the bundler sees only `
            + '"export function|class|const NAME" at the start of a line, see docs/SPEC.md §8.1)');
        }
      }
    }
    const imports = m.deps.map((d) => `const { ${d.names.join(', ')} } = ${ident(d.file)};`).join('\n');
    nextLine += newlines(parts[parts.length - 1]) + 2; // the previous part and the blank line after it
    const head = `// ---- ${f} ----\nconst ${ident(f)} = (() => {\n${imports}\n`;
    const start = nextLine + newlines(head);
    ranges.push({ file: f, start, end: start + newlines(m.body) });
    parts.push(`${head}${m.body}\nreturn { ${m.exports.join(', ')} };\n})();`);
  }
  const where = (n) => {
    const r = ranges.find((x) => n >= x.start && n <= x.end);
    return r ? { file: r.file, line: n - r.start + 1 } : null;
  };
  return { code: parts.join('\n\n'), files: order, where };
}

// ---------------------------------------------------------------------------------------
// Checks of the generated scripts

/** " (file:line)" for an error thrown by code compiled under `label`, or "". */
function locate(e, label, where) {
  const m = new RegExp(`${label.replace(/\./g, '\\.')}:(\\d+)`).exec(String(e && e.stack));
  if (!m) return '';
  const n = Number(m[1]);
  const at = where ? where(n) : { file: label, line: n };
  return at ? ` (${at.file}:${at.line})` : ` (${label} line ${n})`;
}

/** Throws unless `code` compiles as a classic script. */
function assertCompiles(code, label, where = null) {
  try {
    new vm.Script(code, { filename: label });
  } catch (e) {
    throw new Error(`${label} does not compile as a classic script${locate(e, label, where)}: ${e.name}: ${e.message}`);
  }
}

// A value that accepts any property access, call or construction: stands in for browser globals.
function inertValue() {
  const p = new Proxy(function () {}, {
    get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : k === 'then' ? undefined : p),
    set: () => true,
    has: () => true,
    apply: () => p,
    construct: () => p,
  });
  return p;
}

const BROWSER_GLOBALS = [
  'window', 'self', 'navigator', 'location', 'history', 'screen', 'localStorage', 'sessionStorage', 'indexedDB',
  'matchMedia', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'fetch', 'Worker', 'Blob',
  'alert', 'confirm', 'prompt', 'addEventListener', 'removeEventListener', 'dispatchEvent', 'Event', 'CustomEvent',
  'Image', 'Audio', 'AudioContext', 'webkitAudioContext', 'Node', 'Element', 'HTMLElement', 'SVGElement',
  'ResizeObserver', 'MutationObserver', 'IntersectionObserver', 'DOMParser', 'devicePixelRatio', 'innerWidth',
  'innerHeight', 'crypto', 'AbortController', 'MessageChannel', 'getSelection', 'visualViewport',
];

/**
 * Runs the bundled app in a sandbox with inert browser globals. document.readyState is 'loading',
 * so only the module bodies run (not start()); they must load without throwing and main.js must
 * reach its start-up line (docs/SPEC.md §8.1).
 */
function smokeTest(code, where) {
  const startEvents = [];
  const inert = inertValue();
  const doc = { readyState: 'loading', addEventListener: (type) => { startEvents.push(type); } };
  const sandbox = {
    document: new Proxy(doc, { get: (t, k) => (k in t ? t[k] : inert) }),
    console, TextEncoder, TextDecoder, WebAssembly, performance, URL, atob, btoa,
  };
  for (const name of BROWSER_GLOBALS) sandbox[name] = inert;
  try {
    vm.runInNewContext(code, sandbox, { filename: 'bundle.js', timeout: 10000 });
  } catch (e) {
    throw new Error(`the bundled app fails while its modules load${locate(e, 'bundle.js', where)}: ${e && e.name}: ${e && e.message}`);
  }
  if (!startEvents.includes('DOMContentLoaded')) {
    throw new Error('the bundled app never registered its DOMContentLoaded listener (main.js must end with the start-up line of docs/SPEC.md §8.1)');
  }
}

// ---------------------------------------------------------------------------------------
// The single-file page

/**
 * Makes inline script text safe inside <script>…</script>: the HTML parser must see neither "</script"
 * (it would end the element) nor "<!--" (it would switch to the escaped state). "\x3C" means "<" in
 * strings, untagged templates and regular expressions (with or without the u/v flag) and keeps the
 * case of what follows. Tagged templates are refused earlier (assertNoRawHazards).
 */
export function escapeScript(text) {
  return text.replace(/<(?=\/script|!--)/gi, '\\x3C');
}

/** Same for inline CSS: "</style" would end the element; "<\/style" is a valid CSS escape. */
export function escapeStyle(css) {
  return css.replace(/<\/(style)/gi, '<\\/$1');
}

/**
 * Builds the single-file page from `webDir` (index.html, style.css, js/) and the wasm bytes.
 * Returns { html, files, code }: the page, the bundled module files and the app script as embedded.
 * Throws if the app script or the worker script does not compile, or if the app's modules cannot load.
 */
export function singleFileHtml(webDir, wasmBytes) {
  let html = fs.readFileSync(path.join(webDir, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(webDir, 'style.css'), 'utf8');
  const linkRe = /<link\b[^>]*rel=["']stylesheet["'][^>]*href=["'](?:\.\/)?style\.css["'][^>]*>/i;
  if (!linkRe.test(html)) throw new Error('index.html: <link rel="stylesheet" href="style.css"> not found');
  html = html.replace(linkRe, () => `<style>\n${escapeStyle(css)}\n</style>`);

  const scriptRe = /<script\b[^>]*type=["']module["'][^>]*src=["'](?:\.\/)?js\/main\.js["'][^>]*>\s*<\/script>/i;
  if (!scriptRe.test(html)) throw new Error('index.html: <script type="module" src="js/main.js"> not found');
  html = html.replace(scriptRe, '');

  const { code, files, where } = bundleModules(path.join(webDir, 'js'), 'main.js');
  const app = escapeScript(code);
  assertCompiles(app, 'bundle.js', where);
  smokeTest(app, where);

  const workerSrc = fs.readFileSync(path.join(webDir, 'js', 'ai-worker.js'), 'utf8');
  assertNoRawHazards(workerSrc, 'ai-worker.js');
  const worker = escapeScript(workerSrc);
  assertCompiles(worker, 'ai-worker.js');

  const b64 = Buffer.from(wasmBytes).toString('base64');
  const injected =
    `<script type="text/plain" id="ai-worker-src">${worker}</script>\n` +
    `<script>globalThis.__HEXCHESS_WASM_B64__ = "${b64}";</script>\n` +
    `<script>\n${app}\n</script>\n`;
  if (!/<\/body>/i.test(html)) throw new Error('index.html: </body> not found');
  html = html.replace(/<\/body>/i, () => `${injected}</body>`);
  return { html, files, code: app };
}
