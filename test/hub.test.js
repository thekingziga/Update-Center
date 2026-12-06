import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import WebSocket from 'ws';

const ROOT = resolve(import.meta.dirname, '..');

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

test('Update Center hub end-to-end API, auth, WS, jobs, approvals and alerts', async (t) => {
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

  // 1. Static files & HEAD /install.sh & method check
  {
    const r = await fetch(`${base}/install.sh`, { method: 'HEAD' });
    assert.equal(r.status, 200);
    assert.ok(Number(r.headers.get('content-length')) > 100);
    assert.equal(await r.text(), '');

    const badMethod = await fetch(`${base}/install.sh`, { method: 'POST' });
    assert.equal(badMethod.status, 405);
  }

  // 2. Initial state & setup & malformed cookie resilience
  {
    const r = await fetch(`${base}/api/state`, { headers: { Cookie: 'broken=%E0%A4%A; other=1' } });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { setup_needed: true, user: null });

    // CSRF check: non-JSON POST rejected with 415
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

    // Second setup attempt blocked
    const setup2 = await req('POST', '/api/setup', { username: 'admin2', password: 'supersecretpassword' });
    assert.equal(setup2.status, 403);
  }

  // 3. Logout with empty body + Content-Type: application/json (verifies frontend api() fix)
  {
    const out = await req('POST', '/api/logout');
    assert.equal(out.status, 200);
    assert.deepEqual(out.json, { ok: true });
    cookie = '';

    const unauth = await req('GET', '/api/hosts');
    assert.equal(unauth.status, 401);

    // Bad login then good login
    const badLogin = await req('POST', '/api/login', { username: 'admin', password: 'wrongpassword' });
    assert.equal(badLogin.status, 401);
    const login = await req('POST', '/api/login', { username: 'admin', password: 'supersecretpassword' });
    assert.equal(login.status, 200);
    assert.ok(cookie.startsWith('uc_session='));
  }

  // 4. Enrollment: single-use + hostname deduplication preserving -1 suffix + case-insensitivity
  let host1, host2;
  {
    const t1 = await req('POST', '/api/enroll-tokens', { label: 'box1' });
    assert.equal(t1.status, 200);
    assert.ok(t1.json.token);

    const e1 = await req('POST', '/api/agent/enroll', { token: t1.json.token, hostname: 'web-1' });
    assert.equal(e1.status, 200);
    assert.equal(e1.json.name, 'web-1');
    host1 = e1.json;

    // Reusing same token fails
    const reuse = await req('POST', '/api/agent/enroll', { token: t1.json.token, hostname: 'web-1' });
    assert.equal(reuse.status, 403);

    // Enrolling another "WEB-1" gets "WEB-1-2" instead of clobbering/stripping "-1"
    const t2 = await req('POST', '/api/enroll-tokens', {});
    const e2 = await req('POST', '/api/agent/enroll', { token: t2.json.token, hostname: 'WEB-1' });
    assert.equal(e2.status, 200);
    assert.equal(e2.json.name, 'WEB-1-2');
    host2 = e2.json;

    // Renaming host2 to collide with host1 (case-insensitive) fails with 409
    const clash = await req('PATCH', `/api/hosts/${host2.host_id}`, { name: 'WEB-1' });
    assert.equal(clash.status, 409);

    // Invalid policy array rejected with 400
    const badPolicy = await req('PATCH', `/api/hosts/${host1.host_id}`, { policy: ['bad'] });
    assert.equal(badPolicy.status, 400);

    // Malformed URL encoding in route param returns 400 (not 500)
    const badEnc = await req('GET', '/api/hosts/%E0%A4%A');
    assert.equal(badEnc.status, 400);
  }

  // 5. UI WebSocket Origin enforcement
  {
    await assert.rejects(() => new Promise((res, rej) => {
      const ws = new WebSocket(`${wsBase}/ws/ui`, {
        headers: { Cookie: cookie, Origin: 'http://evil.example' },
      });
      ws.on('open', () => { ws.close(); res(); });
      ws.on('error', rej);
    }));
  }

  const uiWs = new WebSocket(`${wsBase}/ws/ui`, {
    headers: { Cookie: cookie, Origin: base },
  });
  await new Promise((res, rej) => { uiWs.once('open', res); uiWs.once('error', rej); });
  t.after(() => uiWs.close());

  // 6. Agent WebSocket auth, hello, metrics, failed systemd unit alert, refresh
  {
    await assert.rejects(() => new Promise((res, rej) => {
      const ws = new WebSocket(`${wsBase}/ws/agent`, {
        headers: { Authorization: `Bearer ${host1.host_id}:wrongsecret` },
      });
      ws.on('open', () => { ws.close(); res(); });
      ws.on('error', rej);
    }));
  }

  const agentWs = new WebSocket(`${wsBase}/ws/agent`, {
    headers: { Authorization: `Bearer ${host1.host_id}:${host1.secret}` },
  });
  await new Promise((res, rej) => { agentWs.once('open', res); agentWs.once('error', rej); });
  t.after(() => agentWs.close());

  const helloEv = nextMessage(uiWs, (m) => m.type === 'host_update' && m.host.id === host1.host_id);
  agentWs.send(JSON.stringify({
    type: 'hello',
    agent_version: '0.1.0',
    info: { os: 'Debian 12', kernel: '6.1.0', arch: 'x86_64', pkg_manager: 'apt' },
  }));
  const helloMsg = await helloEv;
  assert.equal(helloMsg.host.online, true);
  assert.equal(helloMsg.host.info.os, 'Debian 12');

  // Refresh with empty body works
  const refreshPromise = nextMessage(agentWs, (m) => m.type === 'refresh');
  const refRes = await req('POST', `/api/hosts/${host1.host_id}/refresh`);
  assert.equal(refRes.status, 200);
  await refreshPromise;

  // Inventory triggers updates alert AND failed systemd unit alert
  const failedUnitEv = nextMessage(uiWs, (m) => m.type === 'event' && m.event.message.includes('failed systemd unit'));
  agentWs.send(JSON.stringify({
    type: 'inventory',
    inventory: {
      pkg_manager: 'apt',
      updates: [{ name: 'openssl', current: '3.0.1', version: '3.0.2', security: true }],
      reboot_required: false,
      failed_units: ['nginx.service'],
    },
  }));
  const failedMsg = await failedUnitEv;
  assert.equal(failedMsg.event.level, 'warn');
  assert.ok(failedMsg.event.message.includes('nginx.service'));

  // 7. Upgrade job -> reboot_required -> ask approval -> approve -> double-approve rejected -> clear completed jobs
  {
    const agentJobP = nextMessage(agentWs, (m) => m.type === 'job' && m.kind === 'upgrade');
    const startRes = await req('POST', `/api/hosts/${host1.host_id}/jobs`, { kind: 'upgrade', params: { security_only: false } });
    assert.equal(startRes.status, 200);
    const job = startRes.json;
    const agentJob = await agentJobP;
    assert.equal(agentJob.job_id, job.id);

    agentWs.send(JSON.stringify({ type: 'job_output', job_id: job.id, data: 'upgrading openssl...\n' }));
    const apprP = nextMessage(uiWs, (m) => m.type === 'approval_update' && m.approval.status === 'pending');
    agentWs.send(JSON.stringify({
      type: 'job_done',
      job_id: job.id,
      exit_code: 0,
      result: { upgraded: 1, reboot_required: true },
    }));
    const apprMsg = await apprP;
    assert.equal(apprMsg.approval.kind, 'reboot');

    // Approve reboot
    const rebootJobP = nextMessage(agentWs, (m) => m.type === 'job' && m.kind === 'reboot');
    const dec = await req('POST', `/api/approvals/${apprMsg.approval.id}`, { approve: true });
    assert.equal(dec.status, 200);
    assert.equal(dec.json.status, 'approved');
    const rebootJob = await rebootJobP;

    // Double approve fails
    const dec2 = await req('POST', `/api/approvals/${apprMsg.approval.id}`, { approve: true });
    assert.equal(dec2.status, 409);

    // Clear completed jobs deletes the finished upgrade job, keeps running reboot job
    const cleared = await req('DELETE', `/api/hosts/${host1.host_id}/jobs`);
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json.deleted, 1);

    const detail = await req('GET', `/api/hosts/${host1.host_id}`);
    assert.equal(detail.json.jobs.length, 1);
    assert.equal(detail.json.jobs[0].id, rebootJob.job_id);
    assert.equal(detail.json.jobs[0].status, 'running');

    // Finish reboot job
    agentWs.send(JSON.stringify({ type: 'job_done', job_id: rebootJob.job_id, exit_code: 0 }));
  }

  // 8. Delete host with empty body + Content-Type: application/json
  {
    const removedP = nextMessage(uiWs, (m) => m.type === 'host_removed' && m.id === host2.host_id);
    const del = await req('DELETE', `/api/hosts/${host2.host_id}`);
    assert.equal(del.status, 200);
    await removedP;
  }

  assert.equal(stderr, '');
});
