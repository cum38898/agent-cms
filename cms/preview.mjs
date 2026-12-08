import { createReadStream, existsSync, realpathSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { childPath } from './files.mjs';
import { readTheme } from './site.mjs';

const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.pdf': 'application/pdf' };

async function serveAsset(root, request, response, url) {
  if (!['GET', 'HEAD'].includes(request.method)) { response.writeHead(405, { Allow: 'GET, HEAD' }).end(); return; }
  const directory = realpathSync(join(root, 'public'));
  let file;
  try {
    const relative = decodeURIComponent(url.pathname).slice(1);
    file = childPath(directory, !relative || relative.endsWith('/') ? `${relative}index.html` : relative);
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
    if (!existsSync(file) || !realpathSync(file).startsWith(directory + sep) || !statSync(file).isFile()) throw new Error();
  } catch { response.writeHead(404).end(); return; }
  response.writeHead(200, { 'Content-Type': types[extname(file).toLowerCase()] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
  if (request.method === 'HEAD') response.end();
  else await pipeline(createReadStream(file), response);
}

export async function preview(root, port) {
  const theme = readTheme(root);
  const hook = theme.preview ? (await import(pathToFileURL(theme.preview).href)).default : null;
  if (theme.preview && typeof hook !== 'function') throw new Error('テーマの preview は default 関数をエクスポートしてください。');
  const runtimeDir = join(root, '.cms', 'runtime');
  const host = '127.0.0.1';
  const server = createServer(async (incoming, outgoing) => {
    try {
      const origin = `http://${host}:${server.address().port}`;
      // Accept only this preview host; a web page on another origin cannot mutate local data.
      if (incoming.headers.host !== new URL(origin).host && incoming.headers.host !== `localhost:${server.address().port}`) {
        outgoing.writeHead(403).end(); return;
      }
      const url = new URL(incoming.url, origin);
      if (url.origin !== origin || (incoming.headers.origin && ![origin, `http://localhost:${server.address().port}`].includes(incoming.headers.origin))) {
        outgoing.writeHead(403).end(); return;
      }
      if (hook) {
        const options = { method: incoming.method, headers: incoming.headers };
        if (!['GET','HEAD'].includes(incoming.method)) Object.assign(options, { body: Readable.toWeb(incoming), duplex: 'half' });
        const result = await hook(new Request(url, options), { root, runtimeDir });
        if (result) {
          outgoing.writeHead(result.status, Object.fromEntries(result.headers));
          if (result.body && incoming.method !== 'HEAD') await pipeline(Readable.fromWeb(result.body), outgoing);
          else outgoing.end();
          return;
        }
      }
      await serveAsset(root, incoming, outgoing, url);
    } catch (error) {
      if (incoming.destroyed && !outgoing.writable) return;
      console.error(error.message);
      if (!outgoing.headersSent) outgoing.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      outgoing.end('プレビューを表示できませんでした。');
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  return { server, url: `http://${host}:${server.address().port}/` };
}
