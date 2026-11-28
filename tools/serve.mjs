// Zero-dependency static file server for local development.
// Usage: node tools/serve.mjs [--port 8080] [--dir web]   (--port 0 picks a free port)
// Serves .wasm with the application/wasm MIME type (required by WebAssembly.instantiateStreaming).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function usage(problem) {
  console.error(`serve.mjs: ${problem}\nusage: node tools/serve.mjs [--port 0-65535] [--dir <folder>]`);
  process.exit(1);
}

const portText = String(arg('port', process.env.PORT || 8080));
const port = /^\d{1,5}$/.test(portText) ? Number(portText) : NaN;
if (!(port <= 65535)) usage(`invalid port "${portText}"`);
const dir = path.resolve(ROOT, arg('dir', 'web'));
let dirStat;
try {
  dirStat = fs.statSync(dir);
} catch {
  /* reported below */
}
if (!dirStat || !dirStat.isDirectory()) usage(`not a folder: ${dir}`);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

function sendError(res, status, text) {
  const headers = { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' };
  if (status === 503) headers['Retry-After'] = '1';
  res.writeHead(status, headers).end(text);
}

function handle(req, res) {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    res.writeHead(400).end('Bad request');
    return;
  }
  // No file name contains NUL, and the fs functions throw on one.
  if (urlPath.includes('\0')) {
    res.writeHead(400).end('Bad request');
    return;
  }
  if (urlPath.endsWith('/')) urlPath += 'index.html';
  const filePath = path.resolve(dir, '.' + urlPath);
  if (filePath !== dir && !filePath.startsWith(dir + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  const notFound = () => sendError(res, 404, `404 Not found: ${urlPath}`);
  // stat only to avoid opening directories (or FIFOs on POSIX). The file is then opened before any
  // header is sent and its size taken from the open handle: a file that is locked, replaced or deleted
  // in between (web/hexchess.wasm while tools/build.mjs copies it) gets an error status.
  fs.stat(filePath, (err, st0) => {
    if (err || !st0.isFile()) { notFound(); return; }
    fs.open(filePath, 'r', (err, fd) => {
      if (err) {
        if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(err.code)) notFound();
        else if (['EBUSY', 'EAGAIN', 'EMFILE', 'ENFILE'].includes(err.code)) sendError(res, 503, `503 Busy, try again: ${urlPath}`);
        else if (['EACCES', 'EPERM'].includes(err.code)) sendError(res, 403, `403 Forbidden: ${urlPath}`);
        else sendError(res, 500, `500 ${err.code || err.message}: ${urlPath}`);
        return;
      }
      fs.fstat(fd, (err, st) => {
        if (err || !st.isFile()) {
          fs.close(fd, () => {});
          if (err) sendError(res, 500, `500 ${err.code || err.message}: ${urlPath}`);
          else notFound();
          return;
        }
        res.writeHead(200, {
          'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
          'Content-Length': st.size,
          'Cache-Control': 'no-store',
        });
        if (req.method === 'HEAD' || st.size === 0) {
          fs.close(fd, () => {});
          res.end();
          return;
        }
        // `end` caps the body at the advertised length. pipeline (unlike pipe) closes the file when the
        // client goes away and drops just this response on a read error.
        const stream = fs.createReadStream(null, { fd, start: 0, end: st.size - 1 });
        // A file that shrank while being read (rewritten meanwhile): drop the connection, so the client
        // sees a failed download instead of waiting for the bytes that Content-Length promised.
        stream.once('end', () => { if (stream.bytesRead < st.size) res.destroy(); });
        pipeline(stream, res, (e) => {
          if (e && !['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET', 'EPIPE'].includes(e.code)) {
            console.error(`Could not send ${urlPath}: ${e.message}`);
          }
        });
      });
    });
  });
}

const server = http.createServer((req, res) => {
  try {
    handle(req, res);
  } catch (e) {
    console.error(`Request ${req.url} failed: ${e && e.stack ? e.stack : e}`);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});

server.on('error', (e) => {
  console.error(`Server error: ${e.message}`);
  process.exit(1);
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Hex chess dev server: http://localhost:${server.address().port}/  (serving ${path.relative(ROOT, dir) || '.'})`);
});
