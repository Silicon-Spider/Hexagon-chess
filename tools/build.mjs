// Build script (zero npm dependencies).
//   node tools/build.mjs              → cargo build (wasm32) → web/hexchess.wasm → dist/hexchess.html
//   node tools/build.mjs --wasm-only  → only the first two steps
//
// The single-file bundle inlines style.css, every ES module reachable from js/main.js
// (each wrapped in its own function scope, see docs/SPEC.md §8.1 for the conventions that
// make this possible), the AI worker source, and the wasm binary as base64. The result
// runs from file:// with no server. The work itself is in tools/build-lib.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileWasm, singleFileHtml } from './build-lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENGINE = path.join(ROOT, 'engine');
const WEB = path.join(ROOT, 'web');
const DIST = path.join(ROOT, 'dist');

function log(msg) { console.log(`[build] ${msg}`); }

function buildWasm() {
  log('cargo build --release --target wasm32-unknown-unknown');
  const { artifact, bytes, imports } = compileWasm(ENGINE);
  const dst = path.join(WEB, 'hexchess.wasm');
  // Copy only on a change: while the copy runs, a running tools/serve.mjs cannot open the file.
  const same = fs.existsSync(dst) && fs.readFileSync(dst).equals(bytes);
  if (!same) fs.copyFileSync(artifact, dst);
  log(`${same ? 'web/hexchess.wasm is up to date' : 'wrote web/hexchess.wasm'} (${(bytes.length / 1024).toFixed(1)} KiB, imports: ${imports.join(', ') || 'none'})`);
  return bytes;
}

function buildSingleFile(wasmBytes) {
  const { html, files } = singleFileHtml(WEB, wasmBytes);
  fs.mkdirSync(DIST, { recursive: true });
  fs.writeFileSync(path.join(DIST, 'hexchess.html'), html);
  log(`bundled ${files.length} modules (${files.join(', ')})`);
  log(`wrote dist/hexchess.html (${(Buffer.byteLength(html) / 1024).toFixed(1)} KiB)`);
}

try {
  const wasm = buildWasm();
  if (!process.argv.includes('--wasm-only')) buildSingleFile(wasm);
  log('done');
} catch (e) {
  console.error(`[build] FAILED: ${e.message}`);
  process.exit(1);
}
