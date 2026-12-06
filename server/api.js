// REST API. All /api routes except setup/login/agent-enroll require a session.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { db, now, getHost, listHosts, setHostJson, jobRow, logEvent, DEFAULT_POLICY } from './db.js';
import * as auth from './auth.js';
import { publicHost, metricsHistory, disconnectAgent, rpcAgent } from './agents.js';
import {
  startJob, refreshHost, decideApproval, pendingApprovals, clearCompletedJobs,
  scheduleOneTimeReboot, cancelScheduledReboot, JOB_KINDS,
} from './actions.js';
import { broadcast } from './ui.js';
import { isValidCron } from './cron.js';

const AGENT_SRC = readFileSync(resolve(import.meta.dirname, '..', 'agent', 'uc-agent.py'), 'utf8');
export const BUNDLED_AGENT_VERSION = /^VERSION\s*=\s*"([^"]+)"/m.exec(AGENT_SRC)?.[1] || '0.2.0';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (msg) => { throw new HttpError(400, msg); };

export function baseUrl(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  const proto = process.env.TRUST_PROXY === '1' && req.headers['x-forwarded-proto']?.split(',')[0].trim() || 'http';
  return `${proto}://${req.headers.host}`;
}

export function clientIp(req) {
  return process.env.TRUST_PROXY === '1' && req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress;
}

const isHHMM = (v) => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
const isDays = (v) => Array.isArray(v) && v.every((d) => Number.isInteger(d) && d >= 0 && d <= 6);
const SAFE_PKG_RE = /^[A-Za-z0-9][A-Za-z0-9.+_:~-]{0,127}$/;

function validatePolicy(input, current) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) bad('policy must be an object');
  const p = { ...current };
  for (const [k, v] of Object.entries(input)) {
    if (!(k in DEFAULT_POLICY)) bad(`unknown policy field ${k}`);
    const ok = {
      auto_update: typeof v === 'boolean',
      schedule_mode: ['simple', 'cron'].includes(v),
      days: isDays(v),
      time: isHHMM(v),
      cron: typeof v === 'string' && isValidCron(v),
      security_only: typeof v === 'boolean',
      autoremove: typeof v === 'boolean',
      exclude_packages: Array.isArray(v) && v.length <= 200 && v.every((x) => typeof x === 'string' && SAFE_PKG_RE.test(x)),
      pre_update_cmd: typeof v === 'string' && v.length <= 2000,
      post_update_cmd: typeof v === 'string' && v.length <= 2000,
      reboot: ['auto', 'window', 'ask', 'never'].includes(v),
      reboot_window_start: isHHMM(v),
      reboot_window_end: isHHMM(v),
      scheduled_reboot: typeof v === 'boolean',
      reboot_schedule_mode: ['simple', 'cron'].includes(v),
      reboot_days: isDays(v),
      reboot_time: isHHMM(v),
      reboot_cron: typeof v === 'string' && isValidCron(v),
      reboot_only_if_needed: typeof v === 'boolean',
      check_hours: Number.isInteger(v) && v >= 1 && v <= 168,
      alert_offline: typeof v === 'boolean',
      alert_disk_pct: Number.isInteger(v) && v >= 0 && v <= 100,
    }[k];
    if (!ok) bad(`invalid value for ${k}`);
    p[k] = typeof v === 'string' && (k === 'cron' || k === 'reboot_cron') ? v.trim() : v;
  }
  return p;
}

function validateTags(tags) {
  if (!Array.isArray(tags) || tags.length > 16) bad('tags: up to 16 items');
  const clean = [...new Set(tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean))];
  if (!clean.every((t) => /^[\w.-]{1,24}$/.test(t))) bad('tags: 1-24 letters, digits, . _ -');
  return clean;
}

const routes = [];
const route = (method, path, handler, { public: isPublic = false } = {}) => {
  const keys = [];
  const re = new RegExp('^' + path.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler, isPublic });
};

const hostOr404 = (id) => getHost(id) || (() => { throw new HttpError(404, 'host not found'); })();

// --- session ---------------------------------------------------------------
route('GET', '/api/state', ({ user }) => ({
  setup_needed: !auth.hasUsers(),
  user,
  agent_version: BUNDLED_AGENT_VERSION,
}), { public: true });

route('POST', '/api/setup', ({ body, req, res }) => {
  if (auth.hasUsers()) throw new HttpError(403, 'already set up');
  if (typeof body.username !== 'string' || !/^[\w.-]{3,32}$/.test(body.username)) bad('username: 3-32 letters/digits');
  if (typeof body.password !== 'string' || body.password.length < 10) bad('password: at least 10 characters');
  auth.createUser(body.username, body.password);
  return loginResponse(req, res, auth.login(body.username, body.password));
}, { public: true });

route('POST', '/api/login', ({ body, req, res }) => {
  const ip = clientIp(req);
  if (!auth.loginAllowed(ip)) throw new HttpError(429, 'too many attempts, try again in 15 minutes');
  const u = typeof body.username === 'string' && typeof body.password === 'string' && auth.login(body.username, body.password);
  if (!u) { auth.loginFailed(ip); throw new HttpError(401, 'wrong username or password'); }
  auth.loginSucceeded(ip);
  return loginResponse(req, res, u);
}, { public: true });

function loginResponse(req, res, u) {
  res.setHeader('Set-Cookie', auth.sessionCookie(auth.createSession(u.id), baseUrl(req).startsWith('https')));
  return { user: { id: u.id, username: u.username } };
}

route('POST', '/api/logout', ({ req, res }) => {
  auth.destroySession(auth.parseCookies(req.headers.cookie)[auth.COOKIE]);
  res.setHeader('Set-Cookie', auth.sessionCookie('', baseUrl(req).startsWith('https')));
  return { ok: true };
});

route('POST', '/api/password', ({ body, user }) => {
  const row = db.prepare('SELECT pass_hash FROM users WHERE id = ?').get(user.id);
  if (typeof body.old !== 'string' || !auth.verifyPassword(body.old, row.pass_hash)) throw new HttpError(403, 'current password is wrong');
  if (typeof body.new !== 'string' || body.new.length < 10) bad('password: at least 10 characters');
  db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(auth.hashPassword(body.new), user.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
  return { ok: true };
});

// --- hosts -----------------------------------------------------------------
route('GET', '/api/hosts', () => listHosts().map(publicHost));

route('GET', '/api/hosts/:id', ({ params }) => ({
  host: publicHost(hostOr404(params.id)),
  history: metricsHistory(params.id),
  jobs: db.prepare('SELECT * FROM jobs WHERE host_id = ? ORDER BY id DESC LIMIT 30').all(params.id).map((r) => jobRow(r)),
  approvals: pendingApprovals(params.id),
}));

route('PATCH', '/api/hosts/:id', ({ params, body }) => {
  const host = hostOr404(params.id);
  if (body.name !== undefined) {
    if (typeof body.name !== 'string' || !/^[\w.-]{1,63}$/.test(body.name)) bad('name: letters, digits, . _ -');
    const clash = db.prepare('SELECT id FROM hosts WHERE lower(name) = lower(?) AND id != ?').get(body.name, host.id);
    if (clash) throw new HttpError(409, 'another host already uses that name');
    db.prepare('UPDATE hosts SET name = ? WHERE id = ?').run(body.name, host.id);
  }
  if (body.tags !== undefined) setHostJson(host.id, 'tags', validateTags(body.tags));
  if (body.policy !== undefined) setHostJson(host.id, 'policy', validatePolicy(body.policy, host.policy));
  const updated = publicHost(getHost(host.id));
  broadcast({ type: 'host_update', host: updated });
  return updated;
});

route('DELETE', '/api/hosts/:id', ({ params }) => {
  hostOr404(params.id);
  db.prepare('DELETE FROM hosts WHERE id = ?').run(params.id);
  disconnectAgent(params.id);
  broadcast({ type: 'host_removed', id: params.id });
  return { ok: true };
});

route('POST', '/api/hosts/:id/refresh', ({ params }) => {
  hostOr404(params.id);
  try { refreshHost(params.id); } catch (e) { throw new HttpError(409, e.message); }
  return { ok: true };
});

route('POST', '/api/hosts/:id/jobs', ({ params, body, user }) => {
  hostOr404(params.id);
  if (!JOB_KINDS.includes(body.kind)) bad('unknown job kind');
  try { return startJob(params.id, body.kind, body.params || {}, `web:${user.username}`); }
  catch (e) { throw new HttpError(409, e.message); }
});

route('DELETE', '/api/hosts/:id/jobs', ({ params }) => {
  hostOr404(params.id);
  const deleted = clearCompletedJobs(params.id);
  return { ok: true, deleted };
});

route('POST', '/api/hosts/:id/schedule-reboot', ({ params, body, user }) => {
  hostOr404(params.id);
  try { return scheduleOneTimeReboot(params.id, Number(body.at), `web:${user.username}`); }
  catch (e) { throw new HttpError(400, e.message); }
});

route('DELETE', '/api/hosts/:id/schedule-reboot', ({ params, user }) => {
  hostOr404(params.id);
  return cancelScheduledReboot(params.id, `web:${user.username}`);
});

const ALLOWED_RPC = new Set([
  'services_list', 'service_action', 'service_logs',
  'docker_list', 'docker_action', 'docker_logs',
  'procs_list', 'proc_kill', 'pkg_hold',
]);

route('POST', '/api/hosts/:id/rpc', async ({ params, body, user }) => {
  const host = hostOr404(params.id);
  const action = String(body.action || '');
  if (!ALLOWED_RPC.has(action)) bad('unknown rpc action');
  const p = body.params && typeof body.params === 'object' && !Array.isArray(body.params) ? body.params : {};
  try {
    const res = await rpcAgent(host.id, action, p);
    if (action === 'service_action') {
      broadcast({ type: 'event', event: logEvent(host.id, 'info', `⚙️ **${host.name}**: service \`${p.unit}\` ${p.action} by web:${user.username}.`) });
    } else if (action === 'docker_action') {
      const target = p.action === 'prune' ? 'system prune' : `container \`${p.container}\` ${p.action}`;
      broadcast({ type: 'event', event: logEvent(host.id, 'info', `🐳 **${host.name}**: docker ${target} by web:${user.username}.`) });
    } else if (action === 'proc_kill') {
      broadcast({ type: 'event', event: logEvent(host.id, 'warn', `🛑 **${host.name}**: sent SIG${p.signal || 'TERM'} to PID ${p.pid} by web:${user.username}.`) });
    } else if (action === 'pkg_hold') {
      broadcast({ type: 'event', event: logEvent(host.id, 'info', `📌 **${host.name}**: package \`${p.package}\` ${p.hold ? 'held' : 'unheld'} by web:${user.username}.`) });
    }
    return res;
  } catch (e) {
    throw new HttpError(409, e.message);
  }
});

// --- fleet bulk actions ------------------------------------------------------
const BULK_ACTIONS = new Set(['refresh', 'upgrade', 'security_upgrade', 'autoremove', 'exec', 'reboot', 'agent_update']);

route('POST', '/api/bulk', ({ body, user }) => {
  if (!Array.isArray(body.host_ids) || !body.host_ids.length) bad('host_ids required');
  if (!BULK_ACTIONS.has(body.action)) bad('unknown bulk action');
  const by = `web:${user.username}`;
  const results = [];
  for (const id of [...new Set(body.host_ids.map(String))]) {
    const h = getHost(id);
    if (!h) { results.push({ host_id: id, ok: false, error: 'host not found' }); continue; }
    try {
      if (body.action === 'refresh') {
        refreshHost(id);
        results.push({ host_id: id, name: h.name, ok: true });
      } else {
        const kind = body.action === 'security_upgrade' ? 'upgrade' : body.action;
        const params = body.action === 'security_upgrade' ? { security_only: true } : (body.params || {});
        const job = startJob(id, kind, params, by);
        results.push({ host_id: id, name: h.name, ok: true, job_id: job.id });
      }
    } catch (e) {
      results.push({ host_id: id, name: h.name, ok: false, error: e.message });
    }
  }
  return { results };
});

// --- jobs, approvals, events -------------------------------------------------
route('GET', '/api/jobs/:id', ({ params }) =>
  jobRow(db.prepare('SELECT * FROM jobs WHERE id = ?').get(params.id), true) || (() => { throw new HttpError(404, 'job not found'); })());

route('GET', '/api/approvals', () => ({
  pending: pendingApprovals(),
  recent: db.prepare(`SELECT a.*, h.name AS host_name FROM approvals a JOIN hosts h ON h.id = a.host_id
    WHERE a.status != 'pending' ORDER BY a.id DESC LIMIT 20`).all(),
}));

route('POST', '/api/approvals/:id', ({ params, body, user }) => {
  try { return decideApproval(Number(params.id), body.approve === true, `web:${user.username}`); }
  catch (e) { throw new HttpError(409, e.message); }
});

route('GET', '/api/events', ({ url }) => {
  const host = url.searchParams.get('host');
  return db.prepare(`SELECT e.*, h.name AS host_name FROM events e LEFT JOIN hosts h ON h.id = e.host_id
    ${host ? 'WHERE e.host_id = ?' : ''} ORDER BY e.id DESC LIMIT 200`).all(...(host ? [host] : []));
});

// --- enrollment --------------------------------------------------------------
route('POST', '/api/enroll-tokens', ({ req, body }) => {
  const token = auth.randomToken(24);
  db.prepare('INSERT INTO enroll_tokens (token_hash, label, expires_at) VALUES (?, ?, ?)')
    .run(auth.sha256(token), String(body.label || '').slice(0, 64), now() + 24 * 3600e3);
  const base = baseUrl(req);
  const image = process.env.AGENT_IMAGE || 'thekingziga/update-center-agent:latest';
  return {
    token, expires_in_h: 24,
    command: `curl -fsSL ${base}/install.sh | sudo sh -s -- --hub ${base} --token ${token}`,
    docker_command: `docker run -d --name uc-agent --restart unless-stopped --privileged --pid host -e UC_HUB=${base} -e UC_TOKEN=${token} ${image}`,
  };
});

route('POST', '/api/agent/enroll', ({ body }) => {
  if (typeof body.token !== 'string') bad('token required');
  const used = db.prepare(`UPDATE enroll_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?`)
    .run(now(), auth.sha256(body.token), now());
  if (!used.changes) throw new HttpError(403, 'invalid, used or expired enrollment token');
  const base = String(body.hostname || 'host').replace(/[^\w.-]/g, '-').slice(0, 50) || 'host';
  let name = base;
  for (let i = 2; db.prepare('SELECT 1 FROM hosts WHERE lower(name) = lower(?)').get(name); i++) name = `${base}-${i}`;
  const id = randomUUID();
  const secret = auth.randomToken();
  db.prepare('INSERT INTO hosts (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)').run(id, name, auth.sha256(secret), now());
  broadcast({ type: 'host_update', host: publicHost(getHost(id)) });
  return { host_id: id, secret, name };
}, { public: true });

// --- dispatcher --------------------------------------------------------------
export async function handleApi(req, res, url) {
  const user = auth.userFromRequest(req);
  for (const r of routes) {
    const m = r.method === req.method && r.re.exec(url.pathname);
    if (!m) continue;
    if (!r.isPublic && !user) throw new HttpError(401, 'login required');
    let body = {};
    if (req.method !== 'GET') {
      // JSON-only bodies + SameSite=Strict cookie = CSRF protection.
      if (!String(req.headers['content-type']).startsWith('application/json')) throw new HttpError(415, 'JSON required');
      body = await readJson(req);
    }
    let params;
    try { params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])); }
    catch { bad('invalid URL encoding'); }
    return r.handler({ req, res, url, user, body, params });
  }
  throw new HttpError(404, 'not found');
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) throw new HttpError(413, 'body too large');
    chunks.push(c);
  }
  if (!size) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { throw new HttpError(400, 'invalid JSON'); }
}
