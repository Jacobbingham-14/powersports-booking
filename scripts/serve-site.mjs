// ============================================================
// A static file server for apps/site during development.
//
// The customer site is no-build on purpose — it is served as files
// in production too. This exists only so `npm run site:dev` gives
// you a real origin (the widget's origin gating and the Edge
// Functions' CORS both care about that) rather than file://.
// ============================================================
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('../', import.meta.url)), 'apps/site');
const PORT = Number(process.env.PORT ?? 8080);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.txt': 'text/plain; charset=utf-8',
};

createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? '/', `http://localhost:${PORT}`);
    // normalize() plus the prefix check keeps ../ out of the tree.
    const relative = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '');
    let path = join(ROOT, relative);

    if (!path.startsWith(ROOT)) {
      response.writeHead(403).end('forbidden');
      return;
    }

    let info = await stat(path).catch(() => null);
    if (info?.isDirectory()) {
      path = join(path, 'index.html');
      info = await stat(path).catch(() => null);
    }
    if (!info) {
      response.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
      return;
    }

    const body = await readFile(path);
    response.writeHead(200, {
      'Content-Type': TYPES[extname(path)] ?? 'application/octet-stream',
      'Cache-Control': 'no-store',
    }).end(body);
  } catch (error) {
    response.writeHead(500, { 'Content-Type': 'text/plain' }).end(String(error));
  }
}).listen(PORT, () => {
  console.log(`booking site  → http://localhost:${PORT}`);
  console.log(`widget demo   → http://localhost:${PORT}/demo/adventourage.html`);
});
