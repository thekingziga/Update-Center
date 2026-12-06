// Policy scheduler: auto-updates, scheduled/one-time/window reboots, update checks, and DB cleanup.
import { db, listHosts, getHost, setHostJson, now } from './db.js';
import { isOnline, publicHost } from './agents.js';
import { startJob, refreshHost, maybeAutoUpdateAgent } from './actions.js';
import { notify } from './notify.js';
import { broadcast } from './ui.js';
import { recentCronSlot, hhmmToMinutes, inTimeWindow } from './cron.js';

const LATE_WINDOW_MIN = 60; // a missed slot (hub was down) still runs within this many minutes
let lastPrune = 0;

const localDate = (d) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

function dueSlot(mode, days, hhmm, cronExpr, d, prevSlot) {
  if (mode === 'cron') {
    let slot = null;
    try { slot = recentCronSlot(cronExpr, d, LATE_WINDOW_MIN); } catch { return null; }
    const key = slot ? `cron:${slot}` : null;
    return key && key !== prevSlot ? key : null;
  }
  const today = localDate(d);
  const key = `day:${today}`;
  if (!days.includes(d.getDay()) || prevSlot === key) return null;
  const diff = (d.getHours() * 60 + d.getMinutes()) - hhmmToMinutes(hhmm);
  return diff >= 0 && diff <= LATE_WINDOW_MIN ? key : null;
}

export function tick(d = new Date()) {
  const t = d.getTime();
  for (const host of listHosts()) {
    const { policy: p } = host;
    let state = { ...host.state };
    let stateChanged = false;

    // 1. One-time scheduled reboot (`state.scheduled_reboot_at`)
    if (state.scheduled_reboot_at && t >= state.scheduled_reboot_at) {
      const by = state.scheduled_reboot_by || 'schedule';
      delete state.scheduled_reboot_at;
      delete state.scheduled_reboot_by;
      delete state.pending_window_reboot;
      setHostJson(host.id, 'state', state);
      broadcast({ type: 'host_update', host: publicHost(getHost(host.id)) });
      try {
        startJob(host.id, 'reboot', {}, `scheduled:${by}`);
      } catch (e) {
        notify(`⚠️ **${host.name}**: scheduled reboot failed — ${e.message}`, { hostId: host.id, level: 'warn' });
      }
      continue;
    }

    // 2. Maintenance-window reboot (`state.pending_window_reboot`)
    if (state.pending_window_reboot && isOnline(host.id) && inTimeWindow(d, p.reboot_window_start, p.reboot_window_end)) {
      delete state.pending_window_reboot;
      setHostJson(host.id, 'state', state);
      broadcast({ type: 'host_update', host: publicHost(getHost(host.id)) });
      try {
        startJob(host.id, 'reboot', {}, 'window');
      } catch (e) {
        notify(`⚠️ **${host.name}**: maintenance-window reboot failed — ${e.message}`, { hostId: host.id, level: 'warn' });
      }
      continue;
    }

    // 3. Scheduled automatic updates
    if (p.auto_update) {
      const prev = state.last_auto_update_slot || (state.last_auto_update ? `day:${state.last_auto_update}` : null);
      const slot = dueSlot(p.schedule_mode, p.days, p.time, p.cron, d, prev);
      if (slot) {
        state.last_auto_update_slot = slot;
        state.last_auto_update = localDate(d);
        setHostJson(host.id, 'state', state);
        try {
          startJob(host.id, 'upgrade', { security_only: p.security_only }, 'schedule');
        } catch (e) {
          notify(`⚠️ **${host.name}**: scheduled update skipped — ${e.message}`, { hostId: host.id, level: 'warn' });
        }
        continue;
      }
    }

    // 4. Standalone recurring scheduled reboot
    if (p.scheduled_reboot) {
      const slot = dueSlot(p.reboot_schedule_mode, p.reboot_days, p.reboot_time, p.reboot_cron, d, state.last_scheduled_reboot_slot);
      if (slot) {
        state.last_scheduled_reboot_slot = slot;
        setHostJson(host.id, 'state', state);
        if (p.reboot_only_if_needed && !host.inventory.reboot_required) {
          notify(`ℹ️ **${host.name}**: scheduled reboot skipped (no reboot needed).`, { hostId: host.id, quiet: true });
        } else {
          try {
            startJob(host.id, 'reboot', {}, 'schedule');
          } catch (e) {
            notify(`⚠️ **${host.name}**: scheduled reboot skipped — ${e.message}`, { hostId: host.id, level: 'warn' });
          }
          continue;
        }
      }
    }

    // 5. Auto-update agent if hub's bundled uc-agent.py changed on disk
    if (isOnline(host.id) && maybeAutoUpdateAgent(host.id)) continue;

    // 6. Periodic update-list check
    const checked = host.inventory.checked_at || 0;
    const asked = state.refresh_requested_at || 0;
    if (isOnline(host.id) && t - checked > p.check_hours * 3600e3 && t - asked > 15 * 60e3) {
      try { refreshHost(host.id); } catch { /* went offline meanwhile */ }
    }
    if (stateChanged) setHostJson(host.id, 'state', state);
  }

  if (t - lastPrune > 3600e3) {
    lastPrune = t;
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(t);
    db.prepare('DELETE FROM enroll_tokens WHERE expires_at <= ?').run(t);
  }
}

export function startScheduler() {
  setInterval(() => { try { tick(); } catch (e) { console.error('scheduler:', e); } }, 30_000).unref();
}
