// Domain actions: jobs (upgrade / autoremove / reboot / shutdown / exec / agent_update), reboot policy, approvals.
import { db, now, getHost, setHostJson, jobRow, bundledAgent, isAgentOutdated } from './db.js';
import { sendToAgent, isOnline, publicHost } from './agents.js';
import { broadcast } from './ui.js';
import { notify } from './notify.js';
import { inTimeWindow } from './cron.js';

export const JOB_KINDS = ['upgrade', 'autoremove', 'reboot', 'shutdown', 'exec', 'agent_update'];
const MAX_OUTPUT = 512 * 1024;
const SAFE_PKG_RE = /^[A-Za-z0-9][A-Za-z0-9.+_:~-]{0,127}$/;

function cleanPkgList(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map((s) => String(s).trim()).filter(Boolean))].map((p) => {
    if (!SAFE_PKG_RE.test(p)) throw new Error(`invalid package name "${p}"`);
    return p;
  });
}

/**
 * Starts a job on a host. `source` is who asked: 'web:<user>', 'discord:<user>', 'schedule', 'policy', 'window', 'approval'.
 * Throws Error with a user-facing message if the job cannot start.
 */
export function startJob(hostId, kind, params = {}, source) {
  const host = getHost(hostId);
  if (!host) throw new Error('unknown host');
  if (!JOB_KINDS.includes(kind)) throw new Error('unknown job kind');
  if (kind === 'exec' && (typeof params.command !== 'string' || !params.command.trim())) throw new Error('command required');
  if (!isOnline(hostId)) throw new Error(`${host.name} is offline`);
  const busy = db.prepare(`SELECT id, kind FROM jobs WHERE host_id = ? AND status = 'running' AND kind != 'exec'`).get(hostId);
  if (kind !== 'exec' && busy) throw new Error(`${host.name} already has a running ${busy.kind} job (#${busy.id})`);

  let clean = {};
  if (kind === 'upgrade') {
    const packages = cleanPkgList(params.packages);
    clean = {
      security_only: packages.length ? false : !!params.security_only,
      packages,
      autoremove: params.autoremove !== undefined ? !!params.autoremove : host.policy.autoremove,
      exclude: params.exclude !== undefined ? cleanPkgList(params.exclude) : (packages.length ? [] : host.policy.exclude_packages || []),
      pre_cmd: params.pre_cmd !== undefined ? String(params.pre_cmd) : (packages.length ? '' : host.policy.pre_update_cmd || ''),
      post_cmd: params.post_cmd !== undefined ? String(params.post_cmd) : (packages.length ? '' : host.policy.post_update_cmd || ''),
    };
  } else if (kind === 'exec') {
    clean = { command: params.command };
  }

  const info = db.prepare(`INSERT INTO jobs (host_id, kind, params, source, status, created_at)
    VALUES (?, ?, ?, ?, 'running', ?)`).run(hostId, kind, JSON.stringify(clean), source, now());
  const job = jobRow(db.prepare('SELECT * FROM jobs WHERE id = ?').get(info.lastInsertRowid));
  if (!sendToAgent(hostId, { type: 'job', job_id: job.id, kind, params: clean })) {
    db.prepare('DELETE FROM jobs WHERE id = ?').run(job.id);
    throw new Error(`${host.name} is offline`);
  }
  if (kind === 'reboot') {
    const state = { ...host.state, rebooting: true };
    delete state.scheduled_reboot_at;
    delete state.scheduled_reboot_by;
    delete state.pending_window_reboot;
    setHostJson(hostId, 'state', state);
    broadcast({ type: 'host_update', host: publicHost(getHost(hostId)) });
  } else if (kind === 'shutdown') {
    setHostJson(hostId, 'state', { ...host.state, powering_off: true });
  }
  broadcast({ type: 'job_update', job });
  const what = kind === 'exec' ? `\`${clean.command.slice(0, 80)}\``
    : kind === 'upgrade' ? (clean.packages.length ? `upgrade (${clean.packages.length} selected)` : `upgrade${clean.security_only ? ' (security only)' : ''}`)
    : kind;
  notify(`▶️ **${host.name}**: ${what} started by ${source}.`, { hostId, quiet: kind === 'exec' });
  return job;
}

export function appendJobOutput(hostId, jobId, data) {
  const r = db.prepare(`UPDATE jobs SET output = substr(output || ?, -${MAX_OUTPUT})
    WHERE id = ? AND host_id = ? AND status = 'running'`).run(data, jobId, hostId);
  if (r.changes) broadcast({ type: 'job_output', job_id: jobId, data });
}

export function finishJob(hostId, m) {
  const row = db.prepare(`SELECT * FROM jobs WHERE id = ? AND host_id = ? AND status = 'running'`).get(m.job_id, hostId);
  if (!row) return;
  const ok = m.exit_code === 0;
  db.prepare('UPDATE jobs SET status = ?, exit_code = ?, result = ?, finished_at = ? WHERE id = ?')
    .run(ok ? 'success' : 'failed', m.exit_code ?? null, JSON.stringify(m.result || {}), now(), row.id);
  const job = jobRow(db.prepare('SELECT * FROM jobs WHERE id = ?').get(row.id));
  broadcast({ type: 'job_update', job });
  const host = getHost(hostId);
  if (!host) return;

  if (job.kind === 'reboot') {
    if (!ok) {
      setHostJson(hostId, 'state', { ...host.state, rebooting: false });
      notify(`❌ **${host.name}**: reboot failed (exit ${m.exit_code}).`, { hostId, level: 'error' });
    } else notify(`🔄 **${host.name}** is rebooting…`, { hostId });
    return;
  }
  if (job.kind === 'shutdown') {
    if (!ok) {
      const state = { ...host.state };
      delete state.powering_off;
      setHostJson(hostId, 'state', state);
      notify(`❌ **${host.name}**: poweroff failed (exit ${m.exit_code}).`, { hostId, level: 'error' });
    } else notify(`⏻ **${host.name}** is powering off…`, { hostId });
    return;
  }
  if (job.kind === 'agent_update') {
    if (!ok) notify(`❌ **${host.name}**: agent self-update failed (exit ${m.exit_code}).`, { hostId, level: 'error' });
    else notify(`⬆️ **${host.name}**: agent updated${job.result.version ? ` to v${job.result.version}` : ''}.`, { hostId });
    return;
  }
  if (job.kind === 'autoremove') {
    if (!ok) notify(`❌ **${host.name}**: package cleanup failed (exit ${m.exit_code}).`, { hostId, level: 'error' });
    else notify(`🧹 **${host.name}**: package cleanup finished.`, { hostId, quiet: true });
    return;
  }
  if (job.kind === 'exec') return;

  // upgrade
  if (!ok) {
    notify(`❌ **${host.name}**: upgrade failed (exit ${m.exit_code}). See job #${job.id}.`, { hostId, level: 'error' });
    return;
  }
  const n = job.result.upgraded ?? '?';
  notify(`✅ **${host.name}**: upgrade finished (${n} package(s)).${job.result.reboot_required ? ' Reboot required.' : ''}`, { hostId });
  if (job.result.reboot_required && !job.params.packages?.length) applyRebootPolicy(host, job);
}

function applyRebootPolicy(host, job) {
  const mode = host.policy.reboot;
  if (mode === 'auto') {
    try { startJob(host.id, 'reboot', {}, 'policy'); } catch (e) { notify(`⚠️ **${host.name}**: auto reboot failed: ${e.message}`, { hostId: host.id, level: 'warn' }); }
  } else if (mode === 'window') {
    const { reboot_window_start: s, reboot_window_end: e } = host.policy;
    if (inTimeWindow(new Date(), s, e)) {
      try { startJob(host.id, 'reboot', {}, 'window'); } catch (err) { notify(`⚠️ **${host.name}**: window reboot failed: ${err.message}`, { hostId: host.id, level: 'warn' }); }
    } else {
      setHostJson(host.id, 'state', { ...host.state, pending_window_reboot: true });
      broadcast({ type: 'host_update', host: publicHost(getHost(host.id)) });
      notify(`🕒 **${host.name}**: reboot queued for maintenance window (${s}–${e}).`, { hostId: host.id });
    }
  } else if (mode === 'ask') {
    requestApproval(host.id, 'reboot', `Upgrade job #${job.id} requires a reboot`);
  } else {
    notify(`ℹ️ **${host.name}** needs a reboot (policy: never auto-reboot).`, { hostId: host.id });
  }
}

export function scheduleOneTimeReboot(hostId, atMs, by) {
  const host = getHost(hostId);
  if (!host) throw new Error('unknown host');
  if (!Number.isFinite(atMs) || atMs <= now() + 5_000) throw new Error('scheduled time must be in the future');
  setHostJson(hostId, 'state', { ...host.state, scheduled_reboot_at: Math.round(atMs), scheduled_reboot_by: by });
  const updated = publicHost(getHost(hostId));
  broadcast({ type: 'host_update', host: updated });
  notify(`🕒 **${host.name}**: reboot scheduled for ${new Date(atMs).toLocaleString()} by ${by}.`, { hostId });
  return updated;
}

export function cancelScheduledReboot(hostId, by) {
  const host = getHost(hostId);
  if (!host) throw new Error('unknown host');
  const state = { ...host.state };
  const had = !!(state.scheduled_reboot_at || state.pending_window_reboot);
  delete state.scheduled_reboot_at;
  delete state.scheduled_reboot_by;
  delete state.pending_window_reboot;
  setHostJson(hostId, 'state', state);
  const updated = publicHost(getHost(hostId));
  broadcast({ type: 'host_update', host: updated });
  if (had) notify(`🚫 **${host.name}**: scheduled reboot cancelled by ${by}.`, { hostId });
  return updated;
}

/** Marks running jobs as failed when the agent goes away (reboot/shutdown/agent_update count as success). */
export function failRunningJobs(hostId, reason) {
  const rows = db.prepare(`SELECT id, kind FROM jobs WHERE host_id = ? AND status = 'running'`).all(hostId);
  for (const r of rows) {
    const success = ['reboot', 'shutdown', 'agent_update'].includes(r.kind);
    db.prepare(`UPDATE jobs SET status = ?, output = output || ?, finished_at = ? WHERE id = ?`)
      .run(success ? 'success' : 'failed', `\n[${reason}]\n`, now(), r.id);
    broadcast({ type: 'job_update', job: jobRow(db.prepare('SELECT * FROM jobs WHERE id = ?').get(r.id)) });
  }
}

/** Cleans up any jobs left in 'running' state after a hub restart/crash. */
export function failOrphanedJobs(reason = 'hub restarted') {
  const rows = db.prepare(`SELECT id, kind FROM jobs WHERE status = 'running'`).all();
  for (const r of rows) {
    const success = ['reboot', 'shutdown', 'agent_update'].includes(r.kind);
    db.prepare(`UPDATE jobs SET status = ?, output = output || ?, finished_at = ? WHERE id = ?`)
      .run(success ? 'success' : 'failed', `\n[${reason}]\n`, now(), r.id);
  }
  return rows.length;
}

/** Deletes completed (non-running) jobs for a host. */
export function clearCompletedJobs(hostId) {
  const r = db.prepare(`DELETE FROM jobs WHERE host_id = ? AND status != 'running'`).run(hostId);
  return Number(r.changes);
}

export const approvalRow = (id) => db.prepare(
  'SELECT a.*, h.name AS host_name FROM approvals a JOIN hosts h ON h.id = a.host_id WHERE a.id = ?').get(id);

export const pendingApprovals = (hostId) => db.prepare(`SELECT a.*, h.name AS host_name FROM approvals a
  JOIN hosts h ON h.id = a.host_id WHERE a.status = 'pending' ${hostId ? 'AND a.host_id = ?' : ''} ORDER BY a.id`)
  .all(...(hostId ? [hostId] : []));

export function requestApproval(hostId, kind, reason) {
  const existing = db.prepare(`SELECT id FROM approvals WHERE host_id = ? AND kind = ? AND status = 'pending'`).get(hostId, kind);
  if (existing) return approvalRow(existing.id);
  const info = db.prepare('INSERT INTO approvals (host_id, kind, reason, created_at) VALUES (?, ?, ?, ?)')
    .run(hostId, kind, reason, now());
  const a = approvalRow(info.lastInsertRowid);
  broadcast({ type: 'approval_update', approval: a });
  notify(`❓ **${a.host_name}**: ${kind} requested — ${reason}. Approve?`, { hostId, approval: a });
  return a;
}

/** Approve or deny. Returns the updated approval; throws on invalid state. */
export function decideApproval(id, approve, by) {
  const a = approvalRow(id);
  if (!a) throw new Error('unknown approval');
  if (a.status !== 'pending') throw new Error(`already ${a.status} by ${a.decided_by}`);
  if (approve && (a.kind === 'reboot' || a.kind === 'shutdown')) {
    startJob(a.host_id, a.kind, {}, `approval:${by}`); // throws if offline
  }
  db.prepare('UPDATE approvals SET status = ?, decided_at = ?, decided_by = ? WHERE id = ?')
    .run(approve ? 'approved' : 'denied', now(), by, id);
  const updated = approvalRow(id);
  broadcast({ type: 'approval_update', approval: updated });
  if (!approve) notify(`🚫 **${a.host_name}**: ${a.kind} denied by ${by}.`, { hostId: a.host_id });
  return updated;
}

/** Ask the agent to re-check available updates. */
export function refreshHost(hostId) {
  if (!sendToAgent(hostId, { type: 'refresh' })) throw new Error('host is offline');
  const host = getHost(hostId);
  if (!host) return;
  setHostJson(hostId, 'state', { ...host.state, refresh_requested_at: now() });
}

/** Triggers an automatic agent self-update if enabled and the connected agent lags behind bundled uc-agent.py. */
export function maybeAutoUpdateAgent(hostId) {
  if (process.env.AUTO_UPDATE_AGENTS === '0') return false;
  const host = getHost(hostId);
  if (!host || host.policy.auto_update_agent === false || !isOnline(hostId)) return false;
  const b = bundledAgent();
  if (!isAgentOutdated(host.info, b)) return false;
  if (host.state.last_agent_autoupdate_sha === b.sha && now() - (host.state.last_agent_autoupdate_at || 0) < 5 * 60_000) return false;
  const busy = db.prepare(`SELECT 1 FROM jobs WHERE host_id = ? AND status = 'running' AND kind != 'exec'`).get(hostId);
  if (busy) return false;
  setHostJson(hostId, 'state', { ...host.state, last_agent_autoupdate_sha: b.sha, last_agent_autoupdate_at: now() });
  try {
    startJob(hostId, 'agent_update', {}, 'auto');
    return true;
  } catch {
    return false;
  }
}
