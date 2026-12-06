import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const file = process.env.DB_PATH || 'data/hub.db';
mkdirSync(dirname(file), { recursive: true });
export const db = new DatabaseSync(file);
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, pass_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS enroll_tokens (
  token_hash TEXT PRIMARY KEY, label TEXT, expires_at INTEGER NOT NULL, used_at INTEGER);
CREATE TABLE IF NOT EXISTS hosts (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL,
  info TEXT NOT NULL DEFAULT '{}', metrics TEXT NOT NULL DEFAULT '{}', inventory TEXT NOT NULL DEFAULT '{}',
  policy TEXT NOT NULL DEFAULT '{}', state TEXT NOT NULL DEFAULT '{}',
  last_seen INTEGER, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY, host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, params TEXT NOT NULL DEFAULT '{}', source TEXT NOT NULL,
  status TEXT NOT NULL, exit_code INTEGER, output TEXT NOT NULL DEFAULT '', result TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL, finished_at INTEGER);
CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY, host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, reason TEXT, status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL, decided_at INTEGER, decided_by TEXT);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY, host_id TEXT, level TEXT NOT NULL, message TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS jobs_host ON jobs(host_id, id);
CREATE INDEX IF NOT EXISTS events_time ON events(id);
`);
try { db.exec(`ALTER TABLE hosts ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'`); } catch { /* already added */ }

export const now = () => Date.now();

export const DEFAULT_POLICY = {
  auto_update: false,            // run upgrades on schedule
  auto_update_agent: true,       // automatically self-update agent when hub's uc-agent.py changes
  schedule_mode: 'simple',       // 'simple' (days + time) | 'cron'
  days: [0, 1, 2, 3, 4, 5, 6],   // 0 = Sunday
  time: '04:00',                 // hub local time
  cron: '0 4 * * *',             // 5-field cron (hub local time)
  security_only: false,
  autoremove: true,              // run autoremove after full upgrades
  exclude_packages: [],          // package names skipped/held during upgrades
  pre_update_cmd: '',            // optional shell hook before upgrade
  post_update_cmd: '',           // optional shell hook after upgrade
  reboot: 'ask',                 // 'auto' | 'window' | 'ask' | 'never'
  reboot_window_start: '03:00',
  reboot_window_end: '05:00',
  scheduled_reboot: false,       // recurring standalone reboot schedule
  reboot_schedule_mode: 'simple',// 'simple' | 'cron'
  reboot_days: [0],
  reboot_time: '04:30',
  reboot_cron: '30 4 * * 0',
  reboot_only_if_needed: false,  // only reboot on schedule when reboot_required is true
  check_hours: 6,                // how often to refresh the available-updates list
  alert_offline: true,
  alert_disk_pct: 90,
};

const parse = (s, fallback = {}) => {
  try { return JSON.parse(s || JSON.stringify(fallback)); } catch { return fallback; }
};

export function hostRow(row) {
  if (!row) return null;
  const tags = parse(row.tags, []);
  return {
    id: row.id, name: row.name, last_seen: row.last_seen, created_at: row.created_at,
    tags: Array.isArray(tags) ? tags : [],
    info: parse(row.info), metrics: parse(row.metrics), inventory: parse(row.inventory),
    policy: { ...DEFAULT_POLICY, ...parse(row.policy) }, state: parse(row.state),
  };
}

export const getHost = (id) => hostRow(db.prepare('SELECT * FROM hosts WHERE id = ?').get(id));
export const listHosts = () => db.prepare('SELECT * FROM hosts ORDER BY name').all().map(hostRow);
export const findHostByName = (name) =>
  hostRow(db.prepare('SELECT * FROM hosts WHERE lower(name) = lower(?) OR id = ?').get(name, name));

/** Replace one JSON column of a host (column name is from a fixed set, never user input). */
export function setHostJson(id, column, value) {
  if (!['info', 'metrics', 'inventory', 'policy', 'state', 'tags'].includes(column)) throw new Error('bad column');
  db.prepare(`UPDATE hosts SET ${column} = ? WHERE id = ?`).run(JSON.stringify(value), id);
}

export function jobRow(row, withOutput = false) {
  if (!row) return null;
  const j = { ...row, params: parse(row.params), result: parse(row.result) };
  if (!withOutput) delete j.output;
  return j;
}

export function logEvent(hostId, level, message) {
  const created_at = now();
  const info = db.prepare('INSERT INTO events (host_id, level, message, created_at) VALUES (?, ?, ?, ?)')
    .run(hostId, level, message, created_at);
  return { id: Number(info.lastInsertRowid), host_id: hostId, level, message, created_at };
}

export function closeDb() {
  try { db.close(); } catch { /* already closed */ }
}

const AGENT_FILE = resolve(import.meta.dirname, '..', 'agent', 'uc-agent.py');
let cachedBundle = { mtimeMs: -1, version: '0.2.1', sha: '' };

export function bundledAgent() {
  try {
    const st = statSync(AGENT_FILE);
    if (st.mtimeMs !== cachedBundle.mtimeMs) {
      const buf = readFileSync(AGENT_FILE);
      const version = /^VERSION\s*=\s*"([^"]+)"/m.exec(buf.toString('utf8'))?.[1] || '0.2.1';
      const sha = createHash('sha256').update(buf).digest('hex').slice(0, 12);
      cachedBundle = { mtimeMs: st.mtimeMs, version, sha };
    }
  } catch { /* keep last known */ }
  return cachedBundle;
}

export function isAgentOutdated(info = {}, bundle = bundledAgent()) {
  if (!info || !info.agent_version) return false;
  if (info.agent_sha && bundle.sha) return info.agent_sha !== bundle.sha;
  return info.agent_version !== bundle.version;
}
