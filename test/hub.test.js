import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { gunzipSync } from 'node:zlib';
import WebSocket from 'ws';
import { isValidCron, matchesCron, recentCronSlot, inTimeWindow } from '../server/cron.js';

const ROOT = resolve(import.meta.dirname, '..');

test('Cron parser, slot matcher, and maintenance-window helpers', () => {
  assert.equal(isValidCron('0 4 * * *'), true);
  assert.equal(isValidCron('*/15 2-5 * jan,jun mon-fri'), true);
  assert.equal(isValidCron('@daily'), true);
  assert.equal(isValidCron('30 4 * * 7'), true);
  assert.equal(isValidCron('60 4 * * *'), false);
  assert.equal(isValidCron('0 25 * * *'), false);
  assert.equal(isValidCron('bad cron'), false);
  assert.equal(isValidCron('* * * *'), false);

  // Sunday 2026-12-06 04:30 local
  const sun = new Date(2026, 11, 6, 4, 30, 0);
  assert.equal(matchesCron('30 4 * * 0', sun), true);
  assert.equal(matchesCron('30 4 * * 7', sun), true);
  assert.equal(matchesCron('30 4 * * sun', sun), true);
  assert.equal(matchesCron('30 4 * * 1', sun), false);

  // Late slot within 60 minutes
  const sunLate = new Date(2026, 11, 6, 5, 10, 0);
  assert.equal(recentCronSlot('30 4 * * 0', sunLate, 60), sun.getTime());
  assert.equal(recentCronSlot('30 4 * * 0', new Date(2026, 11, 6, 6, 0, 0), 60), null);

  // Daytime window 03:00-05:00
  assert.equal(inTimeWindow(new Date(2026, 11, 6, 3, 0), '03:00', '05:00'), true);
  assert.equal(inTimeWindow(new Date(2026, 11, 6, 4, 59), '03:00', '05:00'), true);
  assert.equal(inTimeWindow(new Date(2026, 11, 6, 5, 0), '03:00', '05:00'), false);

  // Overnight window 23:00-05:00
  assert.equal(inTimeWindow(new Date(2026, 11, 6, 23, 30), '23:00', '05:00'), true);
  assert.equal(inTimeWindow(new Date(2026, 11, 6, 2, 15), '23:00', '05:00'), true);
  assert.equal(inTimeWindow(new Date(2026, 11, 6, 12, 0), '23:00', '05:00'), false);
});

test('Scheduler tick handles cron updates, maintenance windows, and one-time/recurring reboots', async (t) => {
  process.env.DB_PATH = ':memory:';
  const { db, getHost, setHostJson, closeDb, bundledAgent } = await import('../server/db.js');
  const { handleAgentConnection } = await import('../server/agents.js');
  const { tick } = await import('../server/scheduler.js');
  t.after(() => closeDb());

  const hostId = 'sched-host-1';
  const b = bundledAgent();
  db.prepare('INSERT INTO hosts (id, name, token_hash, created_at) VALUES (?, ?, ?, ?)').run(hostId, 'box', 'x', Date.now());
  setHostJson(hostId, 'info', { agent_version: b.version, agent_sha: b.sha });

  const sent = [];
  const jobs = () => sent.filter((m) => m.type === 'job');
  const fakeWs = {
    readyState: 1,
    on() {},
    terminate() {},
    close() {},
    ping() {},
    send(raw) { sent.push(JSON.parse(raw)); },
  };
  handleAgentConnection(fakeWs, hostId);

  // 1. Maintenance-window reboot stays queued outside window, fires inside window
  setHostJson(hostId, 'policy', { ...getHost(hostId).policy, reboot: 'window', reboot_window_start: '03:00', reboot_window_end: '05:00' });
  setHostJson(hostId, 'state', { pending_window_reboot: true });

  tick(new Date(2026, 11, 6, 2, 0, 0)); // 02:00 -> outside window
  assert.equal(jobs().length, 0);
  assert.equal(getHost(hostId).state.pending_window_reboot, true);

  tick(new Date(2026, 11, 6, 3, 15, 0)); // 03:15 -> inside window!
  assert.equal(jobs().length, 1);
  assert.equal(jobs()[0].kind, 'reboot');
  assert.equal(getHost(hostId).state.pending_window_reboot, undefined);
  db.prepare(`UPDATE jobs SET status = 'success' WHERE id = ?`).run(jobs()[0].job_id);
  setHostJson(hostId, 'state', {});

  // 2. Cron auto-update triggers once per slot and does not re-trigger in same slot
  sent.length = 0;
  setHostJson(hostId, 'policy', { ...getHost(hostId).policy, auto_update: true, schedule_mode: 'cron', cron: '15 4 * * *' });
  tick(new Date(2026, 11, 6, 4, 20, 0)); // 5 min after 04:15 slot
  assert.equal(jobs().length, 1);
  assert.equal(jobs()[0].kind, 'upgrade');
  db.prepare(`UPDATE jobs SET status = 'success' WHERE id = ?`).run(jobs()[0].job_id);

  tick(new Date(2026, 11, 6, 4, 25, 0)); // same slot -> should not fire again
  assert.equal(jobs().length, 1);

  // 3. One-time scheduled reboot fires when due
  sent.length = 0;
  const dueAt = new Date(2026, 11, 6, 6, 0, 0).getTime();
  setHostJson(hostId, 'state', { ...getHost(hostId).state, scheduled_reboot_at: dueAt, scheduled_reboot_by: 'web:admin' });
  tick(new Date(dueAt - 60_000)); // 1 min early
  assert.equal(jobs().length, 0);
  tick(new Date(dueAt + 1_000)); // due!
  assert.equal(jobs().length, 1);
  assert.equal(jobs()[0].kind, 'reboot');
  // 4. Automatic agent push-update fires once when agent_sha lags behind hub, and loop-breaker prevents spam
  db.prepare(`UPDATE jobs SET status = 'success' WHERE host_id = ?`).run(hostId);
  sent.length = 0;
  setHostJson(hostId, 'info', { agent_version: '0.1.0', agent_sha: '000000000000' });
  setHostJson(hostId, 'state', {});
  tick(new Date());
  assert.equal(jobs().length, 1);
  assert.equal(jobs()[0].kind, 'agent_update');
  db.prepare(`UPDATE jobs SET status = 'success' WHERE id = ?`).run(jobs()[0].job_id);

  // Within 5-minute cooldown for the same bundled SHA, does not loop-spam
  tick(new Date());
  assert.equal(jobs().length, 1);
});

function getFreePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
    s.on('error', rej);
  });
}

async function waitForHub(base) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/api/state`);
      if (r.ok) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('hub did not start in time');
}

function nextMessage(ws, predicate = () => true, timeoutMs = 5000) {
  return new Promise((res, rej) => {
    const timer = setTimeout(() => { cleanup(); rej(new Error('timeout waiting for ws message')); }, timeoutMs);
    const onMsg = (raw) => {
      const msg = JSON.parse(raw.toString());
      if (predicate(msg)) { cleanup(); res(msg); }
    };
    const cleanup = () => { clearTimeout(timer); ws.off('message', onMsg); };
    ws.on('message', onMsg);
  });
}

test('Update Center hub end-to-end API, schedules, RPC, bulk actions, jobs, approvals and alerts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'uc-test-'));
  const dbPath = join(dir, 'hub.db');
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;

  const proc = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DB_PATH: dbPath },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d.toString(); });

  t.after(async () => {
    if (proc.exitCode === null) {
      proc.kill();
      await new Promise((r) => proc.once('exit', r));
    }
    rmSync(dir, { recursive: true, force: true });
  });

  await waitForHub(base);

  let cookie = '';
  async function req(method, path, body, extraHeaders = {}) {
    const headers = { ...(cookie ? { Cookie: cookie } : {}), ...extraHeaders };
    if (method !== 'GET' && !('Content-Type' in headers)) headers['Content-Type'] = 'application/json';
    const r = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    });
    const setCookie = r.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-json */ }
    return { status: r.status, headers: r.headers, text, json };
  }

  // 1. Static files, HEAD /install.sh, and dynamic .deb package generation
  {
    const r = await fetch(`${base}/install.sh`, { method: 'HEAD' });
    assert.equal(r.status, 200);
    assert.ok(Number(r.headers.get('content-length')) > 100);
    assert.equal(await r.text(), '');

    const badMethod = await fetch(`${base}/install.sh`, { method: 'POST' });
    assert.equal(badMethod.status, 405);

    const debRes = await fetch(`${base}/agent/update-center-agent.deb`);
    assert.equal(debRes.status, 200);
    assert.equal(debRes.headers.get('content-type'), 'application/vnd.debian.binary-package');
    assert.match(debRes.headers.get('content-disposition'), /update-center-agent_0\.2\.2_all\.deb/);
    const debBuf = Buffer.from(await debRes.arrayBuffer());
    assert.equal(debBuf.subarray(0, 8).toString('ascii'), '!<arch>\n');

    // Parse ar members: debian-binary, control.tar.gz, data.tar.gz
    const members = {};
    let off = 8;
    while (off < debBuf.length) {
      const name = debBuf.subarray(off, off + 16).toString('ascii').trim();
      const size = Number(debBuf.subarray(off + 48, off + 58).toString('ascii').trim());
      assert.equal(debBuf.subarray(off + 58, off + 60).toString('ascii'), '`\n');
      off += 60;
      members[name] = debBuf.subarray(off, off + size);
      off += size + (size % 2);
    }
    assert.equal(members['debian-binary'].toString('ascii'), '2.0\n');
    const controlTar = gunzipSync(members['control.tar.gz']).toString('utf8');
    assert.match(controlTar, /Package: update-center-agent/);
    assert.match(controlTar, /Version: 0\.2\.2/);
    assert.match(controlTar, /Architecture: all/);
    const dataTar = gunzipSync(members['data.tar.gz']).toString('utf8');
    assert.match(dataTar, /\.\/opt\/update-center\/uc-agent\.py/);
    assert.match(dataTar, /\.\/usr\/local\/bin\/uc-agent/);
    assert.match(dataTar, /\.\/etc\/systemd\/system\/uc-agent\.service/);
  }

  // 2. Initial state & setup & malformed cookie resilience
  let bundledSha = '';
  {
    const r = await fetch(`${base}/api/state`, { headers: { Cookie: 'broken=%E0%A4%A; other=1' } });
    assert.equal(r.status, 200);
    const st = await r.json();
    assert.equal(st.setup_needed, true);
    assert.equal(st.user, null);
    assert.equal(st.agent_version, '0.2.2');
    assert.match(st.agent_sha, /^[0-9a-f]{12}$/);
    bundledSha = st.agent_sha;

    const csrf = await fetch(`${base}/api/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ username: 'admin', password: 'supersecretpassword' }),
    });
    assert.equal(csrf.status, 415);

    const setup = await req('POST', '/api/setup', { username: 'admin', password: 'supersecretpassword' });
    assert.equal(setup.status, 200);
    assert.equal(setup.json.user.username, 'admin');
    assert.ok(cookie.startsWith('uc_session='));

    const setup2 = await req('POST', '/api/setup', { username: 'admin2', password: 'supersecretpassword' });
    assert.equal(setup2.status, 403);
  }

  // 3. Logout & login
  {
    const out = await req('POST', '/api/logout');
    assert.equal(out.status, 200);
    cookie = '';

    const unauth = await req('GET', '/api/hosts');
    assert.equal(unauth.status, 401);

    const badLogin = await req('POST', '/api/login', { username: 'admin', password: 'wrongpassword' });
    assert.equal(badLogin.status, 401);
    const login = await req('POST', '/api/login', { username: 'admin', password: 'supersecretpassword' });
    assert.equal(login.status, 200);
  }

  // 4. Enrollment, tags, extended policy (cron, maintenance window, scheduled reboot, hooks, excludes)
  let host1, host2;
  {
    const t1 = await req('POST', '/api/enroll-tokens', { label: 'box1' });
    assert.ok(t1.json.deb_url.endsWith('/agent/update-center-agent.deb'));
    assert.ok(t1.json.deb_command.includes('uc-agent enroll'));
    assert.equal(t1.json.docker_command, undefined);
    const e1 = await req('POST', '/api/agent/enroll', { token: t1.json.token, hostname: 'web-1' });
    assert.equal(e1.status, 200);
    assert.equal(e1.json.name, 'web-1');
    host1 = e1.json;

    const t2 = await req('POST', '/api/enroll-tokens', {});
    const e2 = await req('POST', '/api/agent/enroll', { token: t2.json.token, hostname: 'WEB-1' });
    assert.equal(e2.status, 200);
    assert.equal(e2.json.name, 'WEB-1-2');
    host2 = e2.json;

    // Tags + full scheduling policy
    const patched = await req('PATCH', `/api/hosts/${host1.host_id}`, {
      tags: ['Prod', 'vps', 'prod'],
      policy: {
        auto_update: true,
        schedule_mode: 'cron',
        cron: '0 3 * * *',
        autoremove: false,
        exclude_packages: ['docker-ce'],
        pre_update_cmd: 'echo pre',
        post_update_cmd: 'echo post',
        reboot: 'window',
        reboot_window_start: '03:00',
        reboot_window_end: '03:01',
        scheduled_reboot: true,
        reboot_schedule_mode: 'cron',
        reboot_cron: '30 4 * * 0',
        reboot_only_if_needed: true,
      },
    });
    assert.equal(patched.status, 200);
    assert.deepEqual(patched.json.tags, ['prod', 'vps']);
    assert.equal(patched.json.policy.schedule_mode, 'cron');
    assert.equal(patched.json.policy.reboot, 'window');
    assert.deepEqual(patched.json.policy.exclude_packages, ['docker-ce']);

    // Invalid cron expression rejected
    const badCron = await req('PATCH', `/api/hosts/${host1.host_id}`, { policy: { cron: '99 99 * * *' } });
    assert.equal(badCron.status, 400);

    // Invalid package in exclude_packages rejected
    const badPkg = await req('PATCH', `/api/hosts/${host1.host_id}`, { policy: { exclude_packages: ['-oEvil=1'] } });
    assert.equal(badPkg.status, 400);
  }

  // 5. Connect UI & Agent WebSockets
  const uiWs = new WebSocket(`${wsBase}/ws/ui`, { headers: { Cookie: cookie, Origin: base } });
  await new Promise((res, rej) => { uiWs.once('open', res); uiWs.once('error', rej); });
  t.after(() => uiWs.close());

  const agentWs = new WebSocket(`${wsBase}/ws/agent`, {
    headers: { Authorization: `Bearer ${host1.host_id}:${host1.secret}` },
  });
  await new Promise((res, rej) => { agentWs.once('open', res); agentWs.once('error', rej); });
  t.after(() => agentWs.close());

  // Automatically answer RPCs from the hub on our mock agent
  agentWs.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'rpc') {
      if (m.action === 'services_list') {
        agentWs.send(JSON.stringify({
          type: 'rpc_res', id: m.id, ok: true,
          data: { manager: 'systemd', services: [{ unit: 'nginx.service', active: 'active', sub: 'running', enabled: 'enabled', description: 'Nginx' }] },
        }));
      } else if (m.action === 'service_action') {
        agentWs.send(JSON.stringify({ type: 'rpc_res', id: m.id, ok: true, data: { output: 'restarted' } }));
      } else if (m.action === 'pkg_hold') {
        agentWs.send(JSON.stringify({ type: 'rpc_res', id: m.id, ok: true, data: { held: [m.params.package] } }));
      }
    }
  });

  const helloEv = nextMessage(uiWs, (m) => m.type === 'host_update' && m.host.id === host1.host_id);
  agentWs.send(JSON.stringify({
    type: 'hello',
    agent_version: '0.2.2',
    agent_sha: bundledSha,
    info: { os: 'Debian 12', kernel: '6.1.0', arch: 'x86_64', pkg_manager: 'apt', init: 'systemd' },
  }));
  await helloEv;

  // 6. Test RPC relay + audit event logging
  {
    const svcs = await req('POST', `/api/hosts/${host1.host_id}/rpc`, { action: 'services_list' });
    assert.equal(svcs.status, 200);
    assert.equal(svcs.json.services[0].unit, 'nginx.service');

    const auditEv = nextMessage(uiWs, (m) => m.type === 'event' && m.event.message.includes('nginx.service'));
    const act = await req('POST', `/api/hosts/${host1.host_id}/rpc`, {
      action: 'service_action',
      params: { unit: 'nginx.service', action: 'restart' },
    });
    assert.equal(act.status, 200);
    await auditEv;

    const holdRes = await req('POST', `/api/hosts/${host1.host_id}/rpc`, {
      action: 'pkg_hold',
      params: { package: 'linux-image-amd64', hold: true },
    });
    assert.equal(holdRes.status, 200);
    assert.deepEqual(holdRes.json.held, ['linux-image-amd64']);
  }

  // 7. One-time scheduled reboot + cancel
  {
    const future = Date.now() + 3600_000;
    const sRes = await req('POST', `/api/hosts/${host1.host_id}/schedule-reboot`, { at: future });
    assert.equal(sRes.status, 200);
    assert.equal(sRes.json.state.scheduled_reboot_at, future);

    const cRes = await req('DELETE', `/api/hosts/${host1.host_id}/schedule-reboot`);
    assert.equal(cRes.status, 200);
    assert.equal(cRes.json.state.scheduled_reboot_at, undefined);
  }

  // 8. Selective package upgrade + policy propagation on full upgrade + ask approval
  {
    // Selective upgrade passes packages and skips policy hooks/excludes
    const selJobP = nextMessage(agentWs, (m) => m.type === 'job' && m.kind === 'upgrade');
    const selStart = await req('POST', `/api/hosts/${host1.host_id}/jobs`, {
      kind: 'upgrade',
      params: { packages: ['openssl', 'curl'] },
    });
    assert.equal(selStart.status, 200);
    const selJob = await selJobP;
    assert.deepEqual(selJob.params.packages, ['openssl', 'curl']);
    assert.deepEqual(selJob.params.exclude, []);
    agentWs.send(JSON.stringify({ type: 'job_done', job_id: selJob.job_id, exit_code: 0, result: { upgraded: 2, reboot_required: false } }));

    // Switch reboot policy to 'ask' and verify full upgrade propagates policy exclude + hooks
    await req('PATCH', `/api/hosts/${host1.host_id}`, { policy: { reboot: 'ask' } });
    const fullJobP = nextMessage(agentWs, (m) => m.type === 'job' && m.kind === 'upgrade');
    const fullStart = await req('POST', `/api/hosts/${host1.host_id}/jobs`, { kind: 'upgrade', params: {} });
    assert.equal(fullStart.status, 200);
    const fullJob = await fullJobP;
    assert.deepEqual(fullJob.params.exclude, ['docker-ce']);
    assert.equal(fullJob.params.autoremove, false);
    assert.equal(fullJob.params.pre_cmd, 'echo pre');
    assert.equal(fullJob.params.post_cmd, 'echo post');

    const apprP = nextMessage(uiWs, (m) => m.type === 'approval_update' && m.approval.status === 'pending');
    agentWs.send(JSON.stringify({ type: 'job_done', job_id: fullJob.job_id, exit_code: 0, result: { upgraded: 3, reboot_required: true } }));
    const apprMsg = await apprP;
    assert.equal(apprMsg.approval.kind, 'reboot');

    // Deny reboot approval
    const denyRes = await req('POST', `/api/approvals/${apprMsg.approval.id}`, { approve: false });
    assert.equal(denyRes.status, 200);
    assert.equal(denyRes.json.status, 'denied');
  }

  // 9. Bulk fleet actions (exec on online host1 + offline host2)
  {
    const bulkJobP = nextMessage(agentWs, (m) => m.type === 'job' && m.kind === 'exec');
    const bulk = await req('POST', '/api/bulk', {
      host_ids: [host1.host_id, host2.host_id],
      action: 'exec',
      params: { command: 'uptime' },
    });
    assert.equal(bulk.status, 200);
    assert.equal(bulk.json.results.length, 2);
    assert.equal(bulk.json.results[0].ok, true);
    assert.equal(bulk.json.results[1].ok, false); // host2 is offline
    const bj = await bulkJobP;
    assert.equal(bj.params.command, 'uptime');
    agentWs.send(JSON.stringify({ type: 'job_done', job_id: bj.job_id, exit_code: 0 }));
  }

  // 10. Clear completed jobs & delete host2
  {
    const cleared = await req('DELETE', `/api/hosts/${host1.host_id}/jobs`);
    assert.equal(cleared.status, 200);
    assert.ok(cleared.json.deleted >= 2);

    const removedP = nextMessage(uiWs, (m) => m.type === 'host_removed' && m.id === host2.host_id);
    const del = await req('DELETE', `/api/hosts/${host2.host_id}`);
    assert.equal(del.status, 200);
    await removedP;
  }

  assert.equal(stderr, '');
});
