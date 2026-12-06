import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, resolve, extname, sep } from 'node:path';
import { WebSocketServer } from 'ws';
import { handleApi, HttpError } from './api.js';
import { userFromRequest } from './auth.js';
import { authenticateAgent, handleAgentConnection } from './agents.js';
import { handleUiConnection } from './ui.js';
import { startScheduler } from './scheduler.js';
import { startDiscordBot, stopDiscordBot } from './discord.js';
import { failOrphanedJobs } from './actions.js';
import { closeDb } from './db.js';
import { getAgentDeb } from './deb.js';

const root = resolve(import.meta.dirname, '..');
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.sh': 'text/x-shellscript; charset=utf-8', '.py': 'text/x-python; charset=utf-8', '.svg': 'image/svg+xml' };
// Explicit file map for things served outside public/.
const EXTRA = {
  '/install.sh': 'agent/install.sh',
  '/agent/uc-agent.py': 'agent/uc-agent.py',
  '/vendor/xterm.js': 'node_modules/@xterm/xterm/lib/xterm.js',
  '/vendor/xterm.css': 'node_modules/@xterm/xterm/css/xterm.css',
  '/vendor/addon-fit.js': 'node_modules/@xterm/addon-fit/lib/addon-fit.js',
};
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
};

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD', ...SECURITY_HEADERS }).end('method not allowed');
    return;
  }
  if (pathname === '/agent/update-center-agent.deb') {
    const { filename, buffer } = getAgentDeb();
    res.writeHead(200, {
      'Content-Type': 'application/vnd.debian.binary-package',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': buffer.length,
      'Cache-Control': 'no-cache',
      ...SECURITY_HEADERS,
    });
    res.end(req.method === 'HEAD' ? undefined : buffer);
    return;
  }
  const pub = join(root, 'public');
  let file = EXTRA[pathname] ? join(root, EXTRA[pathname]) : resolve(pub, '.' + (pathname === '/' ? '/index.html' : pathname));
  if (!EXTRA[pathname] && !file.startsWith(pub + sep)) file = join(pub, 'index.html');
  try {
    const data = await readFile(file);
    res.writeHead(200, {
      'Content-Type': TYPES[extname(file)] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
      ...SECURITY_HEADERS,
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch {
    res.writeHead(404, SECURITY_HEADERS).end('not found');
  }
}

const server = createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://x'); } catch {
    res.writeHead(400, { 'Content-Type': 'application/json', ...SECURITY_HEADERS }).end(JSON.stringify({ error: 'bad request' }));
    return;
  }
  if (!url.pathname.startsWith('/api/')) return serveStatic(req, res, url.pathname);
  try {
    const result = await handleApi(req, res, url);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
    res.end(JSON.stringify(result ?? {}));
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (status === 500) console.error(e);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
    res.end(JSON.stringify({ error: status === 500 ? 'internal error' : e.message }));
  }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
server.on('upgrade', (req, socket, head) => {
  let pathname;
  try { ({ pathname } = new URL(req.url, 'http://x')); } catch { return socket.destroy(); }
  const reject = (code) => { socket.write(`HTTP/1.1 ${code} Unauthorized\r\n\r\n`); socket.destroy(); };
  try {
    if (pathname === '/ws/agent') {
      const hostId = authenticateAgent(req);
      if (!hostId) return reject(401);
      return wss.handleUpgrade(req, socket, head, (ws) => handleAgentConnection(ws, hostId));
    }
    if (pathname === '/ws/ui') {
      const user = userFromRequest(req);
      // Origin must match Host: blocks cross-site WebSocket hijacking.
      let originHost = null;
      try { originHost = new URL(req.headers.origin).host; } catch { /* missing/invalid */ }
      if (!user || originHost !== req.headers.host) return reject(401);
      return wss.handleUpgrade(req, socket, head, (ws) => handleUiConnection(ws, user));
    }
  } catch (e) {
    console.error('ws upgrade:', e);
  }
  socket.destroy();
});

failOrphanedJobs();
server.listen(PORT, HOST, () => console.log(`Update Center hub on http://${HOST}:${PORT}`));
startScheduler();
startDiscordBot().catch((e) => console.error('Discord bot failed to start:', e.message));

let shuttingDown = false;
function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${sig}, shutting down…`);
  stopDiscordBot();
  for (const ws of wss.clients) ws.close(1001, 'hub shutting down');
  server.close(() => { closeDb(); process.exit(0); });
  setTimeout(() => { closeDb(); process.exit(0); }, 5000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
