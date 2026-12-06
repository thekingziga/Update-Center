'use strict';
// Update Center web UI — vanilla JS, hash router, live updates over /ws/ui.

const $ = (sel, root = document) => root.querySelector(sel);
const app = $('#app');
const S = {
  user: null, agentVersion: '0.2.2', agentSha: '', hosts: new Map(), approvals: [], ws: null, view: null, detail: null,
  filterTag: '', search: '', bulkMode: false, selected: new Set(),
};

// ---------------------------------------------------------------- utils
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const md = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`(.+?)`/g, '<code>$1</code>');
const bytes = (n) => { if (n == null) return '?'; const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0; while (n >= 1024 && i < 4) { n /= 1024; i++; } return `${n.toFixed(n < 10 && i ? 1 : 0)} ${u[i]}`; };
const ago = (t) => { if (!t) return 'never'; const s = (Date.now() - t) / 1000; if (s < 60) return 'just now'; if (s < 3600) return `${Math.floor(s / 60)}m ago`; if (s < 86400) return `${Math.floor(s / 3600)}h ago`; return `${Math.floor(s / 86400)}d ago`; };
const dur = (s) => { if (!s) return '?'; const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60); return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`; };
const when = (t) => t ? new Date(t).toLocaleString() : '';
const level = (p) => p >= 90 ? 'err' : p >= 75 ? 'warn' : '';
const maxDisk = (m) => Math.max(0, ...((m && m.disks) || []).map((d) => d.pct));
const outdatedAgent = (h) => {
  if (!h.info?.agent_version) return false;
  if (h.info.agent_sha && S.agentSha) return h.info.agent_sha !== S.agentSha;
  return h.info.agent_version !== S.agentVersion;
};

function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  return [...b].map((x, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + x.toString(16).padStart(2, '0')).join('');
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return; } catch { /* fallback below */ }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;opacity:0';
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  if (!ok) throw new Error('Copy failed — select and copy manually.');
}

function toLocalInputValue(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function toast(msg, isErr = false) {
  const el = document.createElement('div');
  el.className = isErr ? 'err' : '';
  el.textContent = msg;
  $('#toast').append(el);
  setTimeout(() => el.remove(), isErr ? 7000 : 4000);
}

async function api(method, path, body) {
  const headers = method !== 'GET' ? { 'Content-Type': 'application/json' } : {};
  const r = await fetch(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== '/api/login') { S.user = null; S.ws?.close(); route(); }
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}
const run = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { toast(e.message, true); } };

// ---------------------------------------------------------------- live socket
function connect() {
  if (S.ws) return;
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/ui`);
  S.ws = ws;
  ws.onopen = () => $('#conn').classList.add('on');
  ws.onclose = () => {
    $('#conn').classList.remove('on');
    S.ws = null;
    if (S.detail?.term) S.detail.term.write('\r\n\x1b[31m[connection to hub lost]\x1b[0m\r\n');
    if (S.user) setTimeout(() => { connect(); loadHosts(); }, 3000);
  };
  ws.onmessage = (e) => onLive(JSON.parse(e.data));
}
const wsSend = (m) => S.ws?.readyState === 1 && (S.ws.send(JSON.stringify(m)), true);

function onLive(m) {
  const d = S.detail;
  switch (m.type) {
    case 'hub_info':
      if (m.agent_version) S.agentVersion = m.agent_version;
      if (m.agent_sha) S.agentSha = m.agent_sha;
      if (S.view === 'hosts') renderHostGrid();
      if (d) renderDetailParts();
      break;
    case 'host_update':
      S.hosts.set(m.host.id, m.host);
      if (S.view === 'hosts') { renderFilterBar(); renderHostGrid(); }
      if (d?.id === m.host.id) renderDetailParts();
      break;
    case 'host_removed':
      S.hosts.delete(m.id);
      S.selected.delete(m.id);
      S.approvals = S.approvals.filter((a) => a.host_id !== m.id);
      renderBadge();
      if (S.view === 'hosts') { renderFilterBar(); renderHostGrid(); }
      if (S.view === 'approvals') run(viewApprovals)();
      if (d?.id === m.id) location.hash = '#/';
      break;
    case 'host_metrics': {
      const h = S.hosts.get(m.id);
      if (h) { h.metrics = m.metrics; h.online = true; }
      if (S.view === 'hosts') renderHostGrid();
      if (d?.id === m.id) {
        d.history.push({ t: m.metrics.at, cpu: m.metrics.cpu_pct, mem: m.metrics.mem_pct, load: m.metrics.load?.[0] });
        if (d.history.length > 360) d.history.shift();
        renderOverview();
      }
      break;
    }
    case 'job_update':
      if (d?.id === m.job.host_id) {
        const i = d.jobs.findIndex((j) => j.id === m.job.id);
        if (i >= 0) d.jobs[i] = m.job; else d.jobs.unshift(m.job);
        renderJobs();
        if (d.openJob === m.job.id) {
          $('#job-title').textContent = `#${m.job.id} ${jobLabel(m.job)} — ${m.job.status}`;
        }
      }
      break;
    case 'job_output':
      if (d?.openJob === m.job_id) {
        const pre = $('#job-log');
        const atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
        if (pre.dataset.placeholder) { pre.textContent = ''; delete pre.dataset.placeholder; }
        pre.textContent += m.data;
        if (atBottom) pre.scrollTop = pre.scrollHeight;
      }
      break;
    case 'approval_update':
      S.approvals = S.approvals.filter((a) => a.id !== m.approval.id);
      if (m.approval.status === 'pending') S.approvals.push(m.approval);
      renderBadge();
      if (S.view === 'approvals') run(viewApprovals)();
      if (d?.id === m.approval.host_id) renderDetailParts();
      break;
    case 'event':
      if (S.view === 'activity') prependEvent($('#events'), m.event);
      if (d?.id === m.event.host_id && d.tab === 'activity') prependEvent($('#host-events'), m.event);
      if (m.event.level === 'error') toast(m.event.message.replace(/\*\*|`/g, ''), true);
      break;
    case 'term_output':
      if (d?.sid === m.sid) d.term.write(Uint8Array.from(atob(m.data), (c) => c.charCodeAt(0)));
      break;
    case 'term_exit':
      if (d?.sid === m.sid) { d.term.write(`\r\n\x1b[33m[session ended${m.reason ? ': ' + m.reason : ''}]\x1b[0m\r\n`); d.sid = null; renderTermBar(); }
      break;
  }
}

async function loadHosts() {
  const [hosts, appr] = await Promise.all([api('GET', '/api/hosts'), api('GET', '/api/approvals')]);
  S.hosts = new Map(hosts.map((h) => [h.id, h]));
  S.approvals = appr.pending;
  renderBadge();
  if (S.view === 'hosts') { renderFilterBar(); renderHostGrid(); }
}

function renderBadge() {
  const b = $('#approval-badge');
  b.hidden = !S.approvals.length;
  b.textContent = S.approvals.length;
}

// ---------------------------------------------------------------- router
async function route() {
  closeTerminal();
  S.detail = null;
  if (!S.user) {
    const st = await api('GET', '/api/state');
    S.user = st.user;
    if (st.agent_version) S.agentVersion = st.agent_version;
    if (st.agent_sha) S.agentSha = st.agent_sha;
    if (!S.user) { $('#topbar').hidden = true; return viewAuth(st.setup_needed); }
    await startSession();
  }
  $('#topbar').hidden = false;
  const [, page, id] = location.hash.replace(/^#/, '').split('/');
  for (const a of document.querySelectorAll('nav a')) a.classList.toggle('active', a.getAttribute('href') === `#/${page || ''}`);
  if (page === 'host' && id) return viewHost(decodeURIComponent(id));
  if (page === 'approvals') return viewApprovals();
  if (page === 'activity') return viewActivity();
  if (page === 'add') return viewAdd();
  if (page === 'settings') return viewSettings();
  return viewHosts();
}
window.addEventListener('hashchange', run(route));

// ---------------------------------------------------------------- auth
function viewAuth(setup) {
  S.view = 'auth';
  app.innerHTML = `<form class="card auth stack" id="auth">
    <h1>${setup ? 'Create admin account' : 'Sign in'}</h1>
    ${setup ? '<p class="muted">First run: this account has full control over every connected server. Use a strong password.</p>' : ''}
    <label class="field">Username <input name="username" autocomplete="username" required></label>
    <label class="field">Password <input name="password" type="password" autocomplete="${setup ? 'new-password' : 'current-password'}" required ${setup ? 'minlength="10"' : ''}></label>
    <button class="primary">${setup ? 'Create account' : 'Sign in'}</button></form>`;
  $('#auth').onsubmit = run(async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const r = await api('POST', setup ? '/api/setup' : '/api/login', { username: String(f.get('username') || '').trim(), password: f.get('password') });
    S.user = r.user;
    await startSession();
    route();
  });
}

async function startSession() {
  connect();
  await loadHosts();
}

// ---------------------------------------------------------------- hosts dashboard & bulk actions
function visibleHosts() {
  const q = S.search.trim().toLowerCase();
  return [...S.hosts.values()]
    .filter((h) => !S.filterTag || (h.tags || []).includes(S.filterTag))
    .filter((h) => !q || h.name.toLowerCase().includes(q) || (h.info.os || '').toLowerCase().includes(q)
      || (h.info.ips || []).some((ip) => ip.includes(q)) || (h.tags || []).some((t) => t.includes(q)))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function viewHosts() {
  S.view = 'hosts';
  app.innerHTML = `<div class="row spread"><h1>Hosts</h1><div class="row" id="fleet-top-actions"></div></div>
    <div id="fleet-stats" class="stats" style="margin-top:14px"></div>
    <div id="fleet-filter" class="row spread" style="margin-top:14px"></div>
    <div id="bulk-bar" class="card stack" style="margin-top:12px" hidden></div>
    <div id="host-grid" class="grid" style="margin-top:16px"></div>`;
  renderFilterBar();
  renderHostGrid();
}

function renderFilterBar() {
  const box = $('#fleet-filter');
  if (!box) return;
  const allTags = [...new Set([...S.hosts.values()].flatMap((h) => h.tags || []))].sort();
  if (S.filterTag && !allTags.includes(S.filterTag)) S.filterTag = '';
  box.hidden = S.hosts.size === 0;
  box.innerHTML = `<div class="row" style="gap:6px">
      <input id="host-search" placeholder="Filter hosts (name, OS, IP, tag)…" value="${esc(S.search)}" style="min-width:230px">
      ${allTags.length ? `<button class="small ${!S.filterTag ? 'active-pill' : ''}" data-tag="">All</button>` : ''}
      ${allTags.map((t) => `<button class="small ${S.filterTag === t ? 'active-pill' : ''}" data-tag="${esc(t)}">#${esc(t)}</button>`).join('')}
    </div>`;
  const inp = $('#host-search');
  inp.oninput = () => { S.search = inp.value; renderHostGrid(); };
  for (const b of box.querySelectorAll('[data-tag]')) {
    b.onclick = () => { S.filterTag = b.dataset.tag; renderFilterBar(); renderHostGrid(); };
  }
}

function renderTopAndBulkBars(allHosts, shown) {
  const top = $('#fleet-top-actions');
  if (top) {
    const outdated = allHosts.filter((h) => h.online && outdatedAgent(h));
    top.innerHTML = `${outdated.length ? `<button id="update-agents">⬆ Update agents (${outdated.length})</button>` : ''}
      ${allHosts.length ? `<button id="toggle-bulk" class="${S.bulkMode ? 'active-pill' : ''}">${S.bulkMode ? 'Done selecting' : 'Bulk actions'}</button>` : ''}
      <button id="check-all">Check all</button><button id="update-all" class="primary">Update all</button>`;
    const ua = $('#update-agents');
    if (ua) ua.onclick = run(async () => {
      if (!confirm(`Self-update agent to v${S.agentVersion} on ${outdated.length} host(s): ${outdated.map((h) => h.name).join(', ')}?`)) return;
      const r = await api('POST', '/api/bulk', { host_ids: outdated.map((h) => h.id), action: 'agent_update' });
      toast(`Started agent update on ${r.results.filter((x) => x.ok).length} host(s).`);
    });
    const tb = $('#toggle-bulk');
    if (tb) tb.onclick = () => { S.bulkMode = !S.bulkMode; if (!S.bulkMode) S.selected.clear(); renderHostGrid(); };
    $('#check-all').onclick = run(async () => {
      const online = shown.filter((h) => h.online);
      if (!online.length) return toast('No online hosts.');
      await api('POST', '/api/bulk', { host_ids: online.map((h) => h.id), action: 'refresh' });
      toast(`Checking ${online.length} host(s)…`);
    });
    $('#update-all').onclick = run(async () => {
      const targets = shown.filter((h) => h.online && h.inventory.updates?.length);
      if (!targets.length) return toast('Nothing to update.');
      if (!confirm(`Install updates on ${targets.length} host(s): ${targets.map((h) => h.name).join(', ')}?`)) return;
      const r = await api('POST', '/api/bulk', { host_ids: targets.map((h) => h.id), action: 'upgrade' });
      toast(`Started ${r.results.filter((x) => x.ok).length} upgrade(s).`);
    });
  }

  const bulk = $('#bulk-bar');
  if (!bulk) return;
  bulk.hidden = !S.bulkMode;
  if (!S.bulkMode) return;
  const ids = [...S.selected].filter((id) => S.hosts.has(id));
  bulk.innerHTML = `<div class="row spread">
      <div class="row"><b>${ids.length} selected</b>
        <button class="small" id="b-sel-vis">Select visible (${shown.length})</button>
        <button class="small" id="b-sel-on">Select online</button>
        <button class="small" id="b-sel-none">Clear</button></div>
      <div class="row">
        <button class="small" data-bact="refresh" ${!ids.length ? 'disabled' : ''}>Check updates</button>
        <button class="small primary" data-bact="upgrade" ${!ids.length ? 'disabled' : ''}>Install updates</button>
        <button class="small" data-bact="security_upgrade" ${!ids.length ? 'disabled' : ''}>Security only</button>
        <button class="small" data-bact="autoremove" ${!ids.length ? 'disabled' : ''}>Clean packages</button>
        <button class="small" data-bact="agent_update" ${!ids.length ? 'disabled' : ''}>Update agent</button>
        <button class="small danger" data-bact="reboot" ${!ids.length ? 'disabled' : ''}>Reboot</button>
      </div></div>
    <form class="row" id="bulk-exec">
      <input name="command" placeholder="Run shell command as root across selected hosts…" style="flex:1;min-width:240px" required>
      <button class="small primary" ${!ids.length ? 'disabled' : ''}>Run on ${ids.length} host(s)</button>
    </form>`;
  $('#b-sel-vis').onclick = () => { for (const h of shown) S.selected.add(h.id); renderHostGrid(); };
  $('#b-sel-on').onclick = () => { S.selected.clear(); for (const h of shown) if (h.online) S.selected.add(h.id); renderHostGrid(); };
  $('#b-sel-none').onclick = () => { S.selected.clear(); renderHostGrid(); };
  for (const b of bulk.querySelectorAll('[data-bact]')) {
    b.onclick = run(async () => {
      const act = b.dataset.bact;
      const names = ids.map((id) => S.hosts.get(id)?.name).filter(Boolean).join(', ');
      if (act !== 'refresh' && !confirm(`Run "${act}" on ${ids.length} host(s) (${names})?`)) return;
      const r = await api('POST', '/api/bulk', { host_ids: ids, action: act });
      const ok = r.results.filter((x) => x.ok).length;
      const fail = r.results.filter((x) => !x.ok);
      toast(`${act}: ${ok}/${ids.length} succeeded${fail.length ? ` (${fail[0].name}: ${fail[0].error})` : ''}`, fail.length > 0 && ok === 0);
    });
  }
  $('#bulk-exec').onsubmit = run(async (e) => {
    e.preventDefault();
    const command = e.target.command.value.trim();
    if (!command || !ids.length) return;
    if (!confirm(`Execute on ${ids.length} host(s)?\n$ ${command}`)) return;
    const r = await api('POST', '/api/bulk', { host_ids: ids, action: 'exec', params: { command } });
    const ok = r.results.filter((x) => x.ok).length;
    e.target.reset();
    toast(`Started command on ${ok}/${ids.length} host(s).`);
  });
}

function meter(label, pct, text) {
  return `<div class="meter"><span>${label}</span><div class="bar"><i class="${level(pct)}" style="width:${Math.min(100, pct || 0)}%"></i></div><span>${text ?? (pct == null ? '–' : Math.round(pct) + '%')}</span></div>`;
}

function renderHostGrid() {
  const grid = $('#host-grid');
  if (!grid) return;
  const allHosts = [...S.hosts.values()];
  const hosts = visibleHosts();
  renderTopAndBulkBars(allHosts, hosts);

  const stats = $('#fleet-stats');
  if (stats) {
    const online = allHosts.filter((h) => h.online).length;
    const withUpdates = allHosts.filter((h) => h.inventory.updates?.length).length;
    const totalUpdates = allHosts.reduce((acc, h) => acc + (h.inventory.updates?.length || 0), 0);
    const needReboot = allHosts.filter((h) => h.inventory.reboot_required).length;
    stats.hidden = !allHosts.length;
    stats.innerHTML = `<div class="stat"><span class="muted small">Hosts</span><b>${allHosts.length}</b></div>
      <div class="stat"><span class="muted small">Online</span><b class="${online === allHosts.length ? 'ok' : 'warn'}">${online} / ${allHosts.length}</b></div>
      <div class="stat"><span class="muted small">Pending updates</span><b class="${totalUpdates ? 'warn' : 'ok'}">${totalUpdates}${withUpdates ? ` <span class="muted small">(${withUpdates} host${withUpdates === 1 ? '' : 's'})</span>` : ''}</b></div>
      <div class="stat"><span class="muted small">Reboot needed</span><b class="${needReboot ? 'err' : 'ok'}">${needReboot}</b></div>`;
  }

  if (!allHosts.length) {
    grid.innerHTML = `<div class="card"><h2>No hosts yet</h2><p class="muted">Install the agent on a server to see it here.</p><a class="btn" href="#/add">Add your first host</a></div>`;
    return;
  }
  if (!hosts.length) {
    grid.innerHTML = `<div class="card"><p class="muted">No hosts match the current filter.</p></div>`;
    return;
  }
  grid.innerHTML = hosts.map((h) => {
    const m = h.online ? h.metrics : {};
    const ups = h.inventory.updates;
    const sec = ups?.filter((u) => u.security).length;
    const pending = S.approvals.some((a) => a.host_id === h.id);
    const sel = S.selected.has(h.id);
    const autoLabel = h.policy.auto_update ? (h.policy.schedule_mode === 'cron' ? `cron ${h.policy.cron}` : `auto ${h.policy.time}`) : '';
    const schedReb = h.state?.scheduled_reboot_at ? new Date(h.state.scheduled_reboot_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    return `<a class="card host-card stack ${sel ? 'selected-card' : ''}" data-hid="${esc(h.id)}" href="#/host/${encodeURIComponent(h.id)}">
      <div class="row spread"><span class="row" style="gap:8px">
          ${S.bulkMode ? `<input type="checkbox" data-sel="${esc(h.id)}" ${sel ? 'checked' : ''}>` : ''}
          <span class="dot ${h.online ? 'on' : ''}"></span><span class="name">${esc(h.name)}</span></span>
        <span class="muted small">${h.online ? 'up ' + dur(m.uptime) : 'seen ' + ago(h.last_seen)}</span></div>
      <div class="muted small">${esc(h.info.os || 'waiting for agent…')} · ${esc(h.info.arch || '')}${m.temp != null ? ` · ${m.temp}°C` : ''}</div>
      ${(h.tags || []).length ? `<div class="row" style="gap:4px">${h.tags.map((t) => `<span class="tag">#${esc(t)}</span>`).join('')}</div>` : ''}
      <div>${meter('CPU', m.cpu_pct)}${meter('RAM', m.mem_pct)}${meter('Disk', h.online ? maxDisk(m) : null)}</div>
      <div class="row" style="gap:6px">
        ${ups == null ? '<span class="badge">updates: ?</span>' : ups.length ? `<span class="badge warn">${ups.length} updates${sec ? ` · ${sec} security` : ''}</span>` : '<span class="badge ok">up to date</span>'}
        ${h.inventory.reboot_required ? '<span class="badge err">reboot required</span>' : ''}
        ${schedReb ? `<span class="badge accent">reboot @ ${esc(schedReb)}</span>` : h.state?.pending_window_reboot ? `<span class="badge accent">reboot ${esc(h.policy.reboot_window_start)}–${esc(h.policy.reboot_window_end)}</span>` : ''}
        ${pending ? '<span class="badge warn">approval pending</span>' : ''}
        ${h.inventory.failed_units?.length ? `<span class="badge err">${h.inventory.failed_units.length} failed unit(s)</span>` : ''}
        ${autoLabel ? `<span class="badge">${esc(autoLabel)}</span>` : ''}
        ${outdatedAgent(h) ? `<span class="badge warn" title="Hub has v${esc(S.agentVersion)}">agent v${esc(h.info.agent_version)} ↑</span>` : ''}
      </div></a>`;
  }).join('');

  if (S.bulkMode) {
    for (const card of grid.querySelectorAll('.host-card')) {
      card.onclick = (e) => {
        e.preventDefault();
        const id = card.dataset.hid;
        if (S.selected.has(id)) S.selected.delete(id); else S.selected.add(id);
        renderHostGrid();
      };
    }
  }
}

// ---------------------------------------------------------------- host detail
const TABS = ['overview', 'updates', 'services', 'docker', 'processes', 'terminal', 'jobs', 'policy', 'activity'];

async function viewHost(id) {
  S.view = 'host';
  const data = await api('GET', `/api/hosts/${encodeURIComponent(id)}`);
  S.hosts.set(id, data.host);
  S.detail = {
    id, history: data.history, jobs: data.jobs, approvals: data.approvals, tab: 'overview',
    openJob: null, term: null, sid: null, showSchedBox: false,
    selPkgs: new Set(),
    services: null, svcFilter: 'all', svcSearch: '', svcLog: null,
    containers: null, dockerAvailable: null, dockerLog: null,
    procs: null, procSort: 'cpu', procSearch: '',
  };
  app.innerHTML = `<div id="host-head"></div><div id="host-sched-box" hidden></div><div id="host-banners"></div>
    <div class="tabs" role="tablist">${TABS.map((t) => `<button role="tab" data-tab="${t}">${t[0].toUpperCase() + t.slice(1)}</button>`).join('')}</div>
    <section data-panel="overview" id="p-overview"></section>
    <section data-panel="updates" id="p-updates"></section>
    <section data-panel="services" id="p-services"></section>
    <section data-panel="docker" id="p-docker"></section>
    <section data-panel="processes" id="p-processes"></section>
    <section data-panel="terminal"><div class="row spread" style="margin-bottom:8px" id="term-bar"></div><div id="terminal"></div></section>
    <section data-panel="jobs" class="stack"><form id="exec-form" class="row card">
        <input name="command" placeholder="Run a command as root, e.g. systemctl restart nginx" style="flex:1;min-width:220px" required>
        <button class="primary">Run</button></form>
      <div class="grid2"><div class="card table-wrap"><div class="row spread" style="margin-bottom:8px"><h2>History</h2><button id="clear-jobs" class="small">Clear completed</button></div><table><thead><tr><th>#</th><th>Job</th><th>Status</th><th>By</th><th>When</th></tr></thead><tbody id="jobs-body"></tbody></table></div>
      <div class="card"><h3 id="job-title">Select a job to see its output</h3><pre class="log" id="job-log"></pre></div></div></section>
    <section data-panel="policy" id="p-policy"></section>
    <section data-panel="activity" id="p-activity"></section>`;
  for (const b of document.querySelectorAll('.tabs button')) b.onclick = () => showTab(b.dataset.tab);
  $('#exec-form').onsubmit = run(async (e) => {
    e.preventDefault();
    const job = await api('POST', `/api/hosts/${encodeURIComponent(id)}/jobs`, { kind: 'exec', params: { command: e.target.command.value } });
    if (!S.detail.jobs.some((j) => j.id === job.id)) S.detail.jobs.unshift(job);
    e.target.reset();
    openJob(job.id);
  });
  $('#clear-jobs').onclick = run(async () => {
    const r = await api('DELETE', `/api/hosts/${encodeURIComponent(id)}/jobs`);
    S.detail.jobs = S.detail.jobs.filter((j) => j.status === 'running');
    if (S.detail.openJob && !S.detail.jobs.some((j) => j.id === S.detail.openJob)) {
      S.detail.openJob = null;
      $('#job-title').textContent = 'Select a job to see its output';
      $('#job-log').textContent = '';
    }
    renderJobs();
    toast(r.deleted ? `Cleared ${r.deleted} completed job(s).` : 'No completed jobs to clear.');
  });
  renderDetailParts();
  renderPolicy();
  showTab('overview');
}

const host = () => S.hosts.get(S.detail.id);
const hostRpc = (action, params) => api('POST', `/api/hosts/${encodeURIComponent(S.detail.id)}/rpc`, { action, params });

function showTab(tab) {
  S.detail.tab = tab;
  for (const b of document.querySelectorAll('.tabs button')) b.classList.toggle('active', b.dataset.tab === tab);
  for (const p of document.querySelectorAll('[data-panel]')) p.hidden = p.dataset.panel !== tab;
  if (tab === 'services' && !S.detail.services) run(loadServices)();
  else if (tab === 'services') renderServices();
  if (tab === 'docker' && !S.detail.containers) run(loadDocker)();
  else if (tab === 'docker') renderDocker();
  if (tab === 'processes' && !S.detail.procs) run(loadProcesses)();
  else if (tab === 'processes') renderProcesses();
  if (tab === 'terminal') { if (!S.detail.term) openTerminal(); else S.detail.fit.fit(); S.detail.term.focus(); }
  if (tab === 'jobs') renderJobs();
  if (tab === 'activity') run(renderHostActivity)();
}

function renderDetailParts() {
  renderHead();
  renderSchedBox();
  renderBanners();
  renderOverview();
  renderUpdates();
  renderTermBar();
}

function startHostJob(kind, params = {}) {
  return run(async () => {
    const job = await api('POST', `/api/hosts/${encodeURIComponent(S.detail.id)}/jobs`, { kind, params });
    if (!S.detail.jobs.some((j) => j.id === job.id)) S.detail.jobs.unshift(job);
    showTab('jobs');
    openJob(job.id);
  })();
}

function renderHead() {
  const h = host();
  const busy = S.detail.jobs.some((j) => j.status === 'running' && j.kind !== 'exec');
  const off = !h.online;
  const eid = encodeURIComponent(h.id);
  const outdated = outdatedAgent(h);
  $('#host-head').innerHTML = `<div class="row spread">
    <div class="row"><span class="dot ${h.online ? 'on' : ''}"></span><h1>${esc(h.name)}</h1>
      <button class="small" id="rename" title="Rename">✎</button>
      ${(h.tags || []).map((t) => `<span class="tag">#${esc(t)}</span>`).join('')}
      <button class="small" id="edit-tags" title="Edit tags"># Tags</button>
      <span class="muted">${h.online ? 'online' : 'offline · last seen ' + ago(h.last_seen)}</span>
      ${outdated ? `<button class="small" id="a-agent-up" ${off || busy ? 'disabled' : ''}>⬆ Update agent (v${esc(h.info.agent_version)} → v${esc(S.agentVersion)})</button>` : ''}</div>
    <div class="row">
      <button id="a-check" ${off ? 'disabled' : ''}>Check updates</button>
      <button id="a-update" class="primary" ${off || busy ? 'disabled' : ''}>Update now</button>
      <button id="a-security" ${off || busy ? 'disabled' : ''}>Security only</button>
      <button id="a-sched-reb">🕒 Schedule reboot</button>
      <button id="a-reboot" class="danger" ${off || busy ? 'disabled' : ''}>Reboot</button>
      <button id="a-poweroff" class="danger" ${off || busy ? 'disabled' : ''} title="Shut down / power off host">⏻ Power off</button>
      <button id="a-remove" class="danger">Remove</button>
    </div></div>`;
  $('#rename').onclick = run(async () => {
    const name = prompt('New name', h.name);
    if (name && name !== h.name) await api('PATCH', `/api/hosts/${eid}`, { name });
  });
  $('#edit-tags').onclick = run(async () => {
    const raw = prompt('Comma-separated tags (e.g. prod, vps, rpi)', (h.tags || []).join(', '));
    if (raw === null) return;
    const tags = raw.split(/[,\s]+/).map((s) => s.trim().replace(/^#/, '')).filter(Boolean);
    await api('PATCH', `/api/hosts/${eid}`, { tags });
  });
  const agBtn = $('#a-agent-up');
  if (agBtn) agBtn.onclick = () => startHostJob('agent_update');
  $('#a-check').onclick = run(async () => { await api('POST', `/api/hosts/${eid}/refresh`); toast('Checking for updates…'); });
  $('#a-update').onclick = () => startHostJob('upgrade', { security_only: false });
  $('#a-security').onclick = () => startHostJob('upgrade', { security_only: true });
  $('#a-sched-reb').onclick = () => { S.detail.showSchedBox = !S.detail.showSchedBox; renderSchedBox(); };
  $('#a-reboot').onclick = run(async () => {
    if (!confirm(`Reboot ${h.name} now?`)) return;
    await api('POST', `/api/hosts/${eid}/jobs`, { kind: 'reboot' });
    toast(`${h.name} is rebooting…`);
  });
  $('#a-poweroff').onclick = run(async () => {
    if (!confirm(`Power off ${h.name} completely?\nYou will need physical/provider console access to turn it back on.`)) return;
    await api('POST', `/api/hosts/${eid}/jobs`, { kind: 'shutdown' });
    toast(`${h.name} is powering off…`);
  });
  $('#a-remove').onclick = run(async () => {
    if (!confirm(`Remove ${h.name}? Its agent will be disconnected and can no longer log in.\nTo uninstall on the server run:\ncurl -fsSL ${location.origin}/install.sh | sudo sh -s -- --uninstall`)) return;
    await api('DELETE', `/api/hosts/${eid}`);
    location.hash = '#/';
  });
}

function renderSchedBox() {
  const box = $('#host-sched-box');
  if (!box) return;
  box.hidden = !S.detail.showSchedBox;
  if (!S.detail.showSchedBox) return;
  const eid = encodeURIComponent(S.detail.id);
  const def = new Date(Date.now() + 3600_000);
  box.innerHTML = `<div class="card row spread" style="margin-top:12px">
    <div class="row"><b>Schedule one-time reboot:</b>
      <button class="small" data-rmin="5">In 5m</button>
      <button class="small" data-rmin="15">In 15m</button>
      <button class="small" data-rmin="60">In 1h</button>
      <button class="small" id="r-tonight">Tonight 03:00</button>
      <input type="datetime-local" id="r-at" value="${toLocalInputValue(def)}">
      <button class="small primary" id="r-set">Schedule</button></div>
    <button class="small" id="r-close">Close</button></div>`;
  const schedAt = (at) => run(async () => {
    await api('POST', `/api/hosts/${eid}/schedule-reboot`, { at });
    S.detail.showSchedBox = false;
    renderSchedBox();
    toast(`Reboot scheduled for ${new Date(at).toLocaleString()}.`);
  })();
  for (const b of box.querySelectorAll('[data-rmin]')) {
    b.onclick = () => schedAt(Date.now() + Number(b.dataset.rmin) * 60_000);
  }
  $('#r-tonight').onclick = () => {
    const d = new Date();
    d.setHours(3, 0, 0, 0);
    if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
    schedAt(d.getTime());
  };
  $('#r-set').onclick = () => {
    const t = new Date($('#r-at').value).getTime();
    if (!Number.isFinite(t)) return toast('Pick a valid date and time.', true);
    schedAt(t);
  };
  $('#r-close').onclick = () => { S.detail.showSchedBox = false; renderSchedBox(); };
}

function renderBanners() {
  const el = $('#host-banners');
  if (!el) return;
  const h = host();
  const eid = encodeURIComponent(h.id);
  const list = S.approvals.filter((a) => a.host_id === S.detail.id);
  const apprHtml = list.map((a) => `<div class="banner row spread" style="margin-top:12px">
    <span>⚠️ <b>${esc(a.kind)}</b> waiting for approval — ${esc(a.reason)} <span class="muted">(${ago(a.created_at)})</span></span>
    <span class="row"><button class="primary" data-approve="${a.id}">Approve</button><button data-deny="${a.id}">Deny</button></span></div>`).join('');

  let schedHtml = '';
  if (h.state?.scheduled_reboot_at) {
    schedHtml = `<div class="banner info row spread" style="margin-top:12px">
      <span>🕒 Reboot scheduled for <b>${esc(when(h.state.scheduled_reboot_at))}</b>${h.state.scheduled_reboot_by ? ` (${esc(h.state.scheduled_reboot_by)})` : ''}</span>
      <span class="row"><button class="small" id="b-reb-now" ${!h.online ? 'disabled' : ''}>Reboot now</button><button class="small danger" id="b-reb-cancel">Cancel</button></span></div>`;
  } else if (h.state?.pending_window_reboot) {
    schedHtml = `<div class="banner info row spread" style="margin-top:12px">
      <span>🕒 Reboot queued for maintenance window <b>${esc(h.policy.reboot_window_start)}–${esc(h.policy.reboot_window_end)}</b></span>
      <span class="row"><button class="small" id="b-reb-now" ${!h.online ? 'disabled' : ''}>Reboot now</button><button class="small danger" id="b-reb-cancel">Cancel</button></span></div>`;
  }
  el.innerHTML = apprHtml + schedHtml;
  bindApprovalButtons(el);
  const rn = $('#b-reb-now');
  if (rn) rn.onclick = run(async () => {
    if (!confirm(`Reboot ${h.name} immediately?`)) return;
    await api('POST', `/api/hosts/${eid}/jobs`, { kind: 'reboot' });
    toast(`${h.name} is rebooting…`);
  });
  const rc = $('#b-reb-cancel');
  if (rc) rc.onclick = run(async () => {
    await api('DELETE', `/api/hosts/${eid}/schedule-reboot`);
    toast('Scheduled reboot cancelled.');
  });
}

function bindApprovalButtons(root) {
  for (const b of root.querySelectorAll('[data-approve],[data-deny]')) {
    b.onclick = run(async () => {
      const id = b.dataset.approve || b.dataset.deny;
      await api('POST', `/api/approvals/${id}`, { approve: !!b.dataset.approve });
    });
  }
}

function spark(points, key, color, max = 100) {
  const pts = points.filter((p) => p[key] != null);
  if (pts.length < 2) return '<p class="muted small">collecting data…</p>';
  const t0 = pts[0].t, t1 = pts[pts.length - 1].t || t0 + 1;
  const top = Math.max(max, ...pts.map((p) => p[key]));
  const coords = pts.map((p) => `${((p.t - t0) / (t1 - t0 || 1) * 300).toFixed(1)},${(60 - p[key] / top * 58).toFixed(1)}`).join(' ');
  return `<svg class="spark" viewBox="0 0 300 60" preserveAspectRatio="none" role="img" aria-label="${key} history"><polyline points="${coords}" stroke="${color}"/></svg>`;
}

function renderOverview() {
  const el = $('#p-overview');
  if (!el) return;
  const h = host(), m = h.online ? h.metrics : {}, i = h.info, inv = h.inventory, hist = S.detail.history;
  el.innerHTML = `<div class="grid2">
    <div class="card"><h2>System</h2><dl class="kv">
      <dt>OS</dt><dd>${esc(i.os)}</dd><dt>Kernel</dt><dd>${esc(i.kernel)} (${esc(i.arch)})</dd>
      <dt>CPU</dt><dd>${esc([i.cpu, i.cpus && `${i.cpus} cores`].filter(Boolean).join(' · '))}</dd><dt>Memory</dt><dd>${bytes(i.mem_total)}</dd>
      <dt>IPs</dt><dd class="mono">${esc((i.ips || []).join(' '))}</dd><dt>Virtualization</dt><dd>${esc(i.virt || 'none')}</dd>
      <dt>Uptime</dt><dd>${dur(m.uptime)}</dd><dt>Packages</dt><dd>${esc(i.pkg_manager || 'unsupported')}${i.init ? ` · init: ${esc(i.init)}` : ''}</dd>
      <dt>Agent</dt><dd>v${esc(i.agent_version)}${i.agent_sha ? ` (${esc(i.agent_sha.slice(0, 7))})` : ''} · Python ${esc(i.python)} ${h.online ? '<button class="small" id="ov-reinstall" style="margin-left:6px">Re-sync agent</button>' : ''}</dd>
    </dl></div>
    <div class="card"><h2>Live</h2>
      ${meter('CPU', m.cpu_pct)}${spark(hist, 'cpu', 'var(--accent)')}
      ${meter('RAM', m.mem_pct, m.mem_used ? bytes(m.mem_used) : undefined)}${spark(hist, 'mem', 'var(--ok)')}
      <p class="muted small">Load ${(m.load || []).map((x) => x.toFixed(2)).join(' / ') || '–'} · Swap ${m.swap_pct ?? '–'}% · ${m.procs ?? '–'} processes
        ${m.temp != null ? ` · <span class="${m.temp > 75 ? 'err' : ''}">${m.temp}°C</span>` : ''}
        ${m.net ? ` · ↓ ${bytes(m.net.rx)}/s ↑ ${bytes(m.net.tx)}/s` : ''}</p></div>
    <div class="card"><h2>Disks</h2>${(m.disks || []).map((d) => `${meter(esc(d.mount.length > 6 ? '…' + d.mount.slice(-5) : d.mount), d.pct)}
      <p class="muted small" style="margin:0 0 8px 52px">${esc(d.mount)} · ${esc(d.fs)} · ${bytes(d.used)} / ${bytes(d.total)}</p>`).join('') || '<p class="muted">–</p>'}</div>
    <div class="card table-wrap"><div class="row spread"><h2>Top processes</h2><button class="small" id="ov-procs">Manage →</button></div><table><thead><tr><th>PID</th><th>CPU%</th><th>MEM%</th><th>Command</th></tr></thead>
      <tbody>${(m.top || []).map((p) => `<tr><td>${p.pid}</td><td>${p.cpu}</td><td>${p.mem}</td><td class="mono">${esc(p.cmd)}</td></tr>`).join('')}</tbody></table></div>
    <div class="card"><div class="row spread"><h2>Services</h2><button class="small" id="ov-svcs">Manage →</button></div>${inv.failed_units?.length
      ? `<p class="err">Failed systemd units:</p><ul>${inv.failed_units.map((u) => `<li class="mono">${esc(u)}</li>`).join('')}</ul>`
      : '<p class="ok">No failed systemd units.</p>'}</div>
    ${inv.containers ? `<div class="card table-wrap"><div class="row spread"><h2>Docker containers</h2><button class="small" id="ov-docker">Manage →</button></div><table><thead><tr><th>Name</th><th>Image</th><th>Status</th></tr></thead><tbody>
      ${inv.containers.slice(0, 8).map((c) => `<tr><td>${esc(c.name)}</td><td class="mono small">${esc(c.image)}</td><td class="${c.state === 'running' ? 'ok' : 'warn'}">${esc(c.status)}</td></tr>`).join('')}</tbody></table></div>` : ''}
  </div>`;
  const ri = $('#ov-reinstall');
  if (ri) ri.onclick = () => startHostJob('agent_update');
  $('#ov-procs').onclick = () => showTab('processes');
  $('#ov-svcs').onclick = () => showTab('services');
  const od = $('#ov-docker');
  if (od) od.onclick = () => showTab('docker');
}

// ---------------------------------------------------------------- updates & holds
function renderUpdates() {
  const el = $('#p-updates');
  if (!el) return;
  const h = host(), inv = h.inventory, ups = inv.updates || [], held = new Set(inv.held || []);
  const sel = S.detail.selPkgs;
  for (const p of [...sel]) if (!ups.some((u) => u.name === p)) sel.delete(p);
  const off = !h.online;
  const busy = S.detail.jobs.some((j) => j.status === 'running' && j.kind !== 'exec');

  el.innerHTML = `<div class="stack">
    <div class="card table-wrap">
      <div class="row spread" style="margin-bottom:10px">
        <div><h2 style="margin:0">${ups.length} available update(s)</h2><span class="muted small">checked ${ago(inv.checked_at)}</span></div>
        <div class="row">
          ${ups.length ? `<button class="small primary" id="u-sel-btn" ${off || busy || !sel.size ? 'disabled' : ''}>Update selected (${sel.size})</button>` : ''}
          <button class="small" id="u-clean" ${off || busy ? 'disabled' : ''}>🧹 Clean / Autoremove</button>
        </div>
      </div>
      ${inv.reboot_required ? `<p class="err">Reboot required${inv.reboot_pkgs?.length ? ' by: ' + esc(inv.reboot_pkgs.join(', ')) : ''}.</p>` : ''}
      ${ups.length ? `<table><thead><tr><th style="width:32px"><input type="checkbox" id="u-all" ${sel.size && sel.size === ups.length ? 'checked' : ''}></th><th>Package</th><th>Installed</th><th>Available</th><th>Flags</th><th style="text-align:right">Hold</th></tr></thead><tbody>
        ${ups.map((u) => {
          const isHeld = held.has(u.name);
          return `<tr><td><input type="checkbox" data-upkg="${esc(u.name)}" ${sel.has(u.name) ? 'checked' : ''}></td>
            <td class="mono">${esc(u.name)}</td><td class="mono muted">${esc(u.current || '')}</td><td class="mono">${esc(u.version || '')}</td>
            <td>${u.security ? '<span class="badge err">security</span> ' : ''}${isHeld ? '<span class="badge warn">held</span>' : ''}</td>
            <td style="text-align:right"><button class="small" data-hold="${esc(u.name)}" data-hval="${isHeld ? '0' : '1'}" ${off ? 'disabled' : ''}>${isHeld ? 'Unhold' : 'Hold'}</button></td></tr>`;
        }).join('')}</tbody></table>` : '<p class="ok">Everything is up to date.</p>'}
    </div>
    <div class="card stack">
      <h2>Held / locked packages (${held.size})</h2>
      <p class="muted small">Held packages are skipped by the package manager (supported natively on apt & zypper; for all distros you can also list excluded packages in the Policy tab).</p>
      ${held.size ? `<div class="row">${[...held].map((p) => `<span class="badge warn">${esc(p)} <button class="small" data-hold="${esc(p)}" data-hval="0" style="padding:0 5px;margin-left:4px" ${off ? 'disabled' : ''}>×</button></span>`).join('')}</div>` : '<p class="muted small">No packages are currently held.</p>'}
      <form class="row" id="hold-form" style="max-width:420px">
        <input name="pkg" placeholder="Package name to hold…" style="flex:1" required>
        <button class="small" ${off ? 'disabled' : ''}>Hold package</button>
      </form>
    </div></div>`;

  const allCb = $('#u-all');
  if (allCb) allCb.onchange = () => {
    if (allCb.checked) for (const u of ups) sel.add(u.name); else sel.clear();
    renderUpdates();
  };
  for (const cb of el.querySelectorAll('[data-upkg]')) {
    cb.onchange = () => {
      if (cb.checked) sel.add(cb.dataset.upkg); else sel.delete(cb.dataset.upkg);
      renderUpdates();
    };
  }
  const selBtn = $('#u-sel-btn');
  if (selBtn) selBtn.onclick = () => startHostJob('upgrade', { packages: [...sel] });
  $('#u-clean').onclick = () => startHostJob('autoremove');
  for (const b of el.querySelectorAll('[data-hold]')) {
    b.onclick = run(async () => {
      const hold = b.dataset.hval === '1';
      await hostRpc('pkg_hold', { package: b.dataset.hold, hold });
      toast(`${b.dataset.hold} ${hold ? 'held' : 'unheld'}.`);
    });
  }
  $('#hold-form').onsubmit = run(async (e) => {
    e.preventDefault();
    const pkg = e.target.pkg.value.trim();
    if (!pkg) return;
    await hostRpc('pkg_hold', { package: pkg, hold: true });
    e.target.reset();
    toast(`${pkg} held.`);
  });
}

// ---------------------------------------------------------------- services tab
async function loadServices() {
  const el = $('#p-services');
  if (el && !S.detail.services) el.innerHTML = '<div class="card"><p class="muted">Loading services…</p></div>';
  const res = await hostRpc('services_list', {});
  if (!S.detail) return;
  S.detail.services = res.services || [];
  S.detail.svcManager = res.manager;
  renderServices();
}

function renderServices() {
  const el = $('#p-services');
  if (!el) return;
  const d = S.detail;
  if (!d.services) { el.innerHTML = '<div class="card"><p class="muted">Host is offline or loading…</p></div>'; return; }
  if (!d.svcManager) { el.innerHTML = '<div class="card"><p class="muted">No supported service manager (systemd / OpenRC) detected on this host.</p></div>'; return; }
  const q = d.svcSearch.trim().toLowerCase();
  const list = d.services.filter((s) => {
    if (d.svcFilter === 'running' && s.active !== 'active') return false;
    if (d.svcFilter === 'failed' && s.active !== 'failed') return false;
    if (d.svcFilter === 'inactive' && s.active === 'active') return false;
    return !q || s.unit.toLowerCase().includes(q) || (s.description || '').toLowerCase().includes(q);
  });

  el.innerHTML = `<div class="stack">
    ${d.svcLog ? `<div class="card stack"><div class="row spread"><h2>Logs: ${esc(d.svcLog.unit)}</h2><div class="row">
      <button class="small" id="svc-log-ref">Refresh</button><button class="small" id="svc-log-close">Close</button></div></div>
      <pre class="log">${esc(d.svcLog.logs || '(empty)')}</pre></div>` : ''}
    <div class="card table-wrap">
      <div class="row spread" style="margin-bottom:10px">
        <div class="row" style="gap:6px">
          <input id="svc-q" placeholder="Filter services…" value="${esc(d.svcSearch)}" style="min-width:200px">
          ${['all', 'running', 'failed', 'inactive'].map((f) => `<button class="small ${d.svcFilter === f ? 'active-pill' : ''}" data-sf="${f}">${f[0].toUpperCase() + f.slice(1)}</button>`).join('')}
        </div>
        <button class="small" id="svc-ref">↻ Refresh (${list.length})</button>
      </div>
      <table><thead><tr><th>Service</th><th>State</th><th>Boot</th><th>Description</th><th style="text-align:right">Actions</th></tr></thead><tbody>
        ${list.slice(0, 150).map((s) => {
          const cls = s.active === 'active' ? 'ok' : s.active === 'failed' ? 'err' : 'muted';
          const isEn = s.enabled === 'enabled';
          return `<tr><td class="mono">${esc(s.unit)}</td>
            <td class="${cls}">${esc(s.active)} (${esc(s.sub)})</td>
            <td class="small muted">${esc(s.enabled || '–')}</td>
            <td class="small muted">${esc(s.description)}</td>
            <td><div class="actions-cell">
              ${s.active === 'active'
                ? `<button class="small" data-sact="restart" data-u="${esc(s.unit)}">Restart</button><button class="small danger" data-sact="stop" data-u="${esc(s.unit)}">Stop</button>`
                : `<button class="small primary" data-sact="start" data-u="${esc(s.unit)}">Start</button>`}
              ${s.enabled === 'enabled' || s.enabled === 'disabled'
                ? `<button class="small" data-sact="${isEn ? 'disable' : 'enable'}" data-u="${esc(s.unit)}">${isEn ? 'Disable' : 'Enable'}</button>` : ''}
              <button class="small" data-slog="${esc(s.unit)}">Logs</button>
            </div></td></tr>`;
        }).join('') || '<tr><td colspan="5" class="muted">No matching services.</td></tr>'}
      </tbody></table>
    </div></div>`;

  const sq = $('#svc-q');
  sq.oninput = () => { d.svcSearch = sq.value; renderServices(); $('#svc-q').focus(); $('#svc-q').setSelectionRange(d.svcSearch.length, d.svcSearch.length); };
  for (const b of el.querySelectorAll('[data-sf]')) b.onclick = () => { d.svcFilter = b.dataset.sf; renderServices(); };
  $('#svc-ref').onclick = run(loadServices);
  for (const b of el.querySelectorAll('[data-sact]')) {
    b.onclick = run(async () => {
      const { sact, u } = b.dataset;
      if (sact === 'stop' && !confirm(`Stop ${u}?`)) return;
      await hostRpc('service_action', { unit: u, action: sact });
      toast(`${u}: ${sact} complete.`);
      await loadServices();
    });
  }
  const fetchLogs = (unit) => run(async () => {
    const r = await hostRpc('service_logs', { unit, lines: 150 });
    d.svcLog = { unit, logs: r.logs };
    renderServices();
  })();
  for (const b of el.querySelectorAll('[data-slog]')) b.onclick = () => fetchLogs(b.dataset.slog);
  if ($('#svc-log-ref')) $('#svc-log-ref').onclick = () => fetchLogs(d.svcLog.unit);
  if ($('#svc-log-close')) $('#svc-log-close').onclick = () => { d.svcLog = null; renderServices(); };
}

// ---------------------------------------------------------------- docker tab
async function loadDocker() {
  const el = $('#p-docker');
  if (el && !S.detail.containers) el.innerHTML = '<div class="card"><p class="muted">Loading Docker containers…</p></div>';
  const res = await hostRpc('docker_list', {});
  if (!S.detail) return;
  S.detail.dockerAvailable = res.available;
  S.detail.containers = res.containers || [];
  renderDocker();
}

function renderDocker() {
  const el = $('#p-docker');
  if (!el) return;
  const d = S.detail;
  if (d.dockerAvailable === false) {
    el.innerHTML = '<div class="card"><p class="muted">Docker is not installed on this host.</p></div>';
    return;
  }
  const cs = d.containers || [];
  el.innerHTML = `<div class="stack">
    ${d.dockerLog ? `<div class="card stack"><div class="row spread"><h2>Container logs: ${esc(d.dockerLog.name)}</h2><div class="row">
      <button class="small" id="dk-log-ref">Refresh</button><button class="small" id="dk-log-close">Close</button></div></div>
      <pre class="log">${esc(d.dockerLog.logs || '(empty)')}</pre></div>` : ''}
    <div class="card table-wrap">
      <div class="row spread" style="margin-bottom:10px">
        <h2 style="margin:0">${cs.length} container(s)</h2>
        <div class="row"><button class="small" id="dk-prune">🧹 Prune unused</button><button class="small" id="dk-ref">↻ Refresh</button></div>
      </div>
      ${cs.length ? `<table><thead><tr><th>Name</th><th>Image</th><th>Status</th><th>Ports</th><th style="text-align:right">Actions</th></tr></thead><tbody>
        ${cs.map((c) => `<tr><td class="mono"><b>${esc(c.name)}</b></td><td class="mono small">${esc(c.image)}</td>
          <td class="${c.state === 'running' ? 'ok' : 'warn'}">${esc(c.status)}</td>
          <td class="mono small muted">${esc(c.ports || '–')}</td>
          <td><div class="actions-cell">
            ${c.state === 'running'
              ? `<button class="small" data-dact="restart" data-c="${esc(c.name)}">Restart</button><button class="small danger" data-dact="stop" data-c="${esc(c.name)}">Stop</button>`
              : `<button class="small primary" data-dact="start" data-c="${esc(c.name)}">Start</button>`}
            <button class="small" data-dact="pull" data-c="${esc(c.name)}" title="Pull latest image">Pull</button>
            <button class="small" data-dlog="${esc(c.name)}">Logs</button>
            <button class="small danger" data-dact="remove" data-c="${esc(c.name)}">Remove</button>
          </div></td></tr>`).join('')}
      </tbody></table>` : '<p class="muted">No containers on this host.</p>'}
    </div></div>`;

  $('#dk-ref').onclick = run(loadDocker);
  $('#dk-prune').onclick = run(async () => {
    if (!confirm('Run `docker system prune -f` (removes stopped containers, unused networks, and dangling images)?')) return;
    await hostRpc('docker_action', { action: 'prune' });
    toast('Docker system pruned.');
    await loadDocker();
  });
  for (const b of el.querySelectorAll('[data-dact]')) {
    b.onclick = run(async () => {
      const { dact, c } = b.dataset;
      if ((dact === 'stop' || dact === 'remove') && !confirm(`${dact === 'remove' ? 'Force remove' : 'Stop'} container ${c}?`)) return;
      toast(`Running docker ${dact} on ${c}…`);
      await hostRpc('docker_action', { container: c, action: dact });
      toast(`${c}: ${dact} complete.`);
      await loadDocker();
    });
  }
  const fetchLogs = (name) => run(async () => {
    const r = await hostRpc('docker_logs', { container: name, lines: 150 });
    d.dockerLog = { name, logs: r.logs };
    renderDocker();
  })();
  for (const b of el.querySelectorAll('[data-dlog]')) b.onclick = () => fetchLogs(b.dataset.dlog);
  if ($('#dk-log-ref')) $('#dk-log-ref').onclick = () => fetchLogs(d.dockerLog.name);
  if ($('#dk-log-close')) $('#dk-log-close').onclick = () => { d.dockerLog = null; renderDocker(); };
}

// ---------------------------------------------------------------- processes tab
async function loadProcesses() {
  const el = $('#p-processes');
  if (el && !S.detail.procs) el.innerHTML = '<div class="card"><p class="muted">Loading processes…</p></div>';
  const res = await hostRpc('procs_list', { sort: S.detail.procSort, limit: 80 });
  if (!S.detail) return;
  S.detail.procs = res.processes || [];
  renderProcesses();
}

function renderProcesses() {
  const el = $('#p-processes');
  if (!el) return;
  const d = S.detail;
  const q = d.procSearch.trim().toLowerCase();
  const list = (d.procs || []).filter((p) => !q || p.cmd.toLowerCase().includes(q) || p.user.toLowerCase().includes(q) || String(p.pid).includes(q));
  el.innerHTML = `<div class="card table-wrap">
    <div class="row spread" style="margin-bottom:10px">
      <div class="row" style="gap:6px">
        <input id="pr-q" placeholder="Filter PID, user, command…" value="${esc(d.procSearch)}" style="min-width:220px">
        <button class="small ${d.procSort === 'cpu' ? 'active-pill' : ''}" data-psort="cpu">Sort: CPU%</button>
        <button class="small ${d.procSort === 'mem' ? 'active-pill' : ''}" data-psort="mem">Sort: MEM%</button>
      </div>
      <button class="small" id="pr-ref">↻ Refresh</button>
    </div>
    <table><thead><tr><th>PID</th><th>User</th><th>CPU%</th><th>MEM%</th><th>RSS</th><th>Time</th><th>Command</th><th style="text-align:right">Signal</th></tr></thead><tbody>
      ${list.map((p) => `<tr><td class="mono">${p.pid}</td><td>${esc(p.user)}</td><td>${p.cpu}</td><td>${p.mem}</td>
        <td class="small muted">${bytes(p.rss)}</td><td class="small muted">${esc(p.time)}</td>
        <td class="mono small" style="max-width:420px;overflow-wrap:anywhere">${esc(p.cmd)}</td>
        <td><div class="actions-cell">
          <button class="small" data-pkill="${p.pid}" data-sig="TERM">Term</button>
          <button class="small danger" data-pkill="${p.pid}" data-sig="KILL">Kill</button>
        </div></td></tr>`).join('') || '<tr><td colspan="8" class="muted">No matching processes.</td></tr>'}
    </tbody></table></div>`;

  const pq = $('#pr-q');
  pq.oninput = () => { d.procSearch = pq.value; renderProcesses(); $('#pr-q').focus(); $('#pr-q').setSelectionRange(d.procSearch.length, d.procSearch.length); };
  for (const b of el.querySelectorAll('[data-psort]')) {
    b.onclick = () => { d.procSort = b.dataset.psort; run(loadProcesses)(); };
  }
  $('#pr-ref').onclick = run(loadProcesses);
  for (const b of el.querySelectorAll('[data-pkill]')) {
    b.onclick = run(async () => {
      const pid = Number(b.dataset.pkill), signal = b.dataset.sig;
      if (!confirm(`Send SIG${signal} to PID ${pid}?`)) return;
      await hostRpc('proc_kill', { pid, signal });
      toast(`Sent SIG${signal} to PID ${pid}.`);
      setTimeout(() => run(loadProcesses)(), 500);
    });
  }
}

// ---------------------------------------------------------------- jobs & policy
function jobLabel(j) {
  if (j.kind === 'exec') return j.params.command;
  if (j.kind === 'upgrade') {
    if (j.params.packages?.length) return `upgrade (${j.params.packages.join(', ')})`;
    return j.params.security_only ? 'upgrade (security)' : 'upgrade';
  }
  return j.kind;
}

function renderJobs() {
  const body = $('#jobs-body');
  if (!body) return;
  const icon = { running: '⏳', success: '✅', failed: '❌' };
  body.innerHTML = S.detail.jobs.map((j) => `<tr class="clickable ${S.detail.openJob === j.id ? 'selected' : ''}" data-job="${j.id}">
    <td>${j.id}</td><td style="max-width:260px;overflow-wrap:anywhere">${esc(jobLabel(j))}</td>
    <td>${icon[j.status] || ''} ${esc(j.status)}${j.exit_code != null && j.exit_code !== 0 ? ` (${j.exit_code})` : ''}</td>
    <td class="small muted">${esc(j.source)}</td><td class="small muted">${ago(j.created_at)}</td></tr>`).join('')
    || '<tr><td colspan="5" class="muted">No jobs yet.</td></tr>';
  for (const tr of body.querySelectorAll('[data-job]')) tr.onclick = () => openJob(Number(tr.dataset.job));
  renderHead();
}

const openJob = run(async (id) => {
  S.detail.openJob = id;
  renderJobs();
  const job = await api('GET', `/api/jobs/${id}`);
  if (S.detail?.openJob !== id) return;
  $('#job-title').textContent = `#${job.id} ${jobLabel(job)} — ${job.status}`;
  const pre = $('#job-log');
  if (job.output) {
    delete pre.dataset.placeholder;
    pre.textContent = job.output;
  } else {
    pre.dataset.placeholder = '1';
    pre.textContent = job.status === 'running' ? 'waiting for output…\n' : '(no output)';
  }
  pre.scrollTop = pre.scrollHeight;
});

function renderPolicy() {
  const p = host().policy;
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  $('#p-policy').innerHTML = `<form id="policy-form" class="grid2">
    <div class="card stack">
      <h2>Automatic updates</h2>
      <label class="check"><input type="checkbox" name="auto_update" ${p.auto_update ? 'checked' : ''}> <b>Install updates automatically</b></label>
      <label class="field" style="max-width:280px">Schedule type
        <select name="schedule_mode" id="pol-umode">
          <option value="simple" ${p.schedule_mode !== 'cron' ? 'selected' : ''}>Visual picker (days & time)</option>
          <option value="cron" ${p.schedule_mode === 'cron' ? 'selected' : ''}>Custom cron expression</option>
        </select></label>
      <div id="pol-usimple" class="subbox stack" ${p.schedule_mode === 'cron' ? 'hidden' : ''}>
        <div class="row">${days.map((d, i) => `<label class="check"><input type="checkbox" name="day" value="${i}" ${p.days.includes(i) ? 'checked' : ''}> ${d}</label>`).join('')}</div>
        <label class="field" style="max-width:200px">At (hub local time) <input type="time" name="time" value="${esc(p.time)}" required></label>
      </div>
      <div id="pol-ucron" class="subbox stack" ${p.schedule_mode !== 'cron' ? 'hidden' : ''}>
        <label class="field">Cron expression (min hour dom month dow)
          <input name="cron" class="mono" value="${esc(p.cron || '0 4 * * *')}" placeholder="0 4 * * *"></label>
        <div class="row small"><span class="muted">Presets:</span>
          <button type="button" class="small" data-ucron="0 4 * * *">Daily 04:00</button>
          <button type="button" class="small" data-ucron="0 3,15 * * *">Twice daily</button>
          <button type="button" class="small" data-ucron="0 3 * * 0">Sun 03:00</button></div>
      </div>
      <label class="check"><input type="checkbox" name="security_only" ${p.security_only ? 'checked' : ''}> Security updates only (apt needs unattended-upgrades)</label>
      <label class="check"><input type="checkbox" name="autoremove" ${p.autoremove !== false ? 'checked' : ''}> Run autoremove / cleanup after full upgrades</label>
      <label class="field">Excluded packages (skipped during upgrades, comma or space separated)
        <input name="exclude_packages" class="mono" value="${esc((p.exclude_packages || []).join(', '))}" placeholder="e.g. docker-ce, postgresql"></label>
      <label class="field">Pre-update hook command (optional — non-zero exit aborts upgrade)
        <input name="pre_update_cmd" class="mono" value="${esc(p.pre_update_cmd || '')}" placeholder="e.g. /usr/local/bin/backup-before-update.sh"></label>
      <label class="field">Post-update hook command (optional)
        <input name="post_update_cmd" class="mono" value="${esc(p.post_update_cmd || '')}" placeholder="e.g. systemctl reload nginx"></label>
    </div>

    <div class="stack">
      <div class="card stack">
        <h2>Post-update reboot & maintenance window</h2>
        <label class="field">When an update requires a reboot
          <select name="reboot" id="pol-rmode">
            <option value="ask" ${p.reboot === 'ask' ? 'selected' : ''}>Ask me first (Discord buttons + web banner)</option>
            <option value="window" ${p.reboot === 'window' ? 'selected' : ''}>Reboot automatically in maintenance window</option>
            <option value="auto" ${p.reboot === 'auto' ? 'selected' : ''}>Reboot automatically immediately</option>
            <option value="never" ${p.reboot === 'never' ? 'selected' : ''}>Never — just notify me</option>
          </select></label>
        <div id="pol-rwin" class="subbox row" ${p.reboot !== 'window' ? 'hidden' : ''}>
          <label class="field">Window start <input type="time" name="reboot_window_start" value="${esc(p.reboot_window_start || '03:00')}"></label>
          <label class="field">Window end <input type="time" name="reboot_window_end" value="${esc(p.reboot_window_end || '05:00')}"></label>
          <span class="muted small">Upgrades can run anytime; if a reboot is needed, the hub waits for this window.</span>
        </div>
      </div>

      <div class="card stack">
        <h2>Standalone scheduled reboots</h2>
        <label class="check"><input type="checkbox" name="scheduled_reboot" ${p.scheduled_reboot ? 'checked' : ''}> <b>Reboot on a recurring schedule</b></label>
        <label class="field" style="max-width:280px">Reboot schedule type
          <select name="reboot_schedule_mode" id="pol-rsmode">
            <option value="simple" ${p.reboot_schedule_mode !== 'cron' ? 'selected' : ''}>Visual picker (days & time)</option>
            <option value="cron" ${p.reboot_schedule_mode === 'cron' ? 'selected' : ''}>Custom cron expression</option>
          </select></label>
        <div id="pol-rsimple" class="subbox stack" ${p.reboot_schedule_mode === 'cron' ? 'hidden' : ''}>
          <div class="row">${days.map((d, i) => `<label class="check"><input type="checkbox" name="rday" value="${i}" ${(p.reboot_days || []).includes(i) ? 'checked' : ''}> ${d}</label>`).join('')}</div>
          <label class="field" style="max-width:200px">At (hub local time) <input type="time" name="reboot_time" value="${esc(p.reboot_time || '04:30')}" required></label>
        </div>
        <div id="pol-rcron" class="subbox stack" ${p.reboot_schedule_mode !== 'cron' ? 'hidden' : ''}>
          <label class="field">Reboot cron expression
            <input name="reboot_cron" class="mono" value="${esc(p.reboot_cron || '30 4 * * 0')}" placeholder="30 4 * * 0"></label>
        </div>
        <label class="check"><input type="checkbox" name="reboot_only_if_needed" ${p.reboot_only_if_needed ? 'checked' : ''}> Only reboot if system reports a reboot is required</label>
      </div>

      <div class="card stack">
        <h2>Checks & alerts</h2>
        <div class="row">
          <label class="field" style="flex:1;min-width:180px">Check updates every (hours) <input type="number" name="check_hours" min="1" max="168" value="${p.check_hours}"></label>
          <label class="field" style="flex:1;min-width:180px">Disk usage alert % (0 = off) <input type="number" name="alert_disk_pct" min="0" max="100" value="${p.alert_disk_pct}"></label>
        </div>
        <label class="check"><input type="checkbox" name="auto_update_agent" ${p.auto_update_agent !== false ? 'checked' : ''}> Automatically update agent when a new hub update is pushed</label>
        <label class="check"><input type="checkbox" name="alert_offline" ${p.alert_offline ? 'checked' : ''}> Notify when the host goes offline</label>
        <div><button class="primary">Save policy</button></div>
      </div>
    </div></form>`;

  const f = $('#policy-form');
  $('#pol-umode').onchange = (e) => {
    $('#pol-usimple').hidden = e.target.value === 'cron';
    $('#pol-ucron').hidden = e.target.value !== 'cron';
  };
  for (const b of f.querySelectorAll('[data-ucron]')) {
    b.onclick = () => { f.cron.value = b.dataset.ucron; };
  }
  $('#pol-rmode').onchange = (e) => { $('#pol-rwin').hidden = e.target.value !== 'window'; };
  $('#pol-rsmode').onchange = (e) => {
    $('#pol-rsimple').hidden = e.target.value === 'cron';
    $('#pol-rcron').hidden = e.target.value !== 'cron';
  };
  f.onsubmit = run(async (e) => {
    e.preventDefault();
    const exclude_packages = f.exclude_packages.value.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
    const policy = {
      auto_update: f.auto_update.checked,
      auto_update_agent: f.auto_update_agent.checked,
      schedule_mode: f.schedule_mode.value,
      days: [...f.querySelectorAll('[name=day]:checked')].map((c) => Number(c.value)),
      time: f.time.value || '04:00',
      cron: f.cron.value.trim() || '0 4 * * *',
      security_only: f.security_only.checked,
      autoremove: f.autoremove.checked,
      exclude_packages,
      pre_update_cmd: f.pre_update_cmd.value.trim(),
      post_update_cmd: f.post_update_cmd.value.trim(),
      reboot: f.reboot.value,
      reboot_window_start: f.reboot_window_start.value || '03:00',
      reboot_window_end: f.reboot_window_end.value || '05:00',
      scheduled_reboot: f.scheduled_reboot.checked,
      reboot_schedule_mode: f.reboot_schedule_mode.value,
      reboot_days: [...f.querySelectorAll('[name=rday]:checked')].map((c) => Number(c.value)),
      reboot_time: f.reboot_time.value || '04:30',
      reboot_cron: f.reboot_cron.value.trim() || '30 4 * * 0',
      reboot_only_if_needed: f.reboot_only_if_needed.checked,
      check_hours: Number(f.check_hours.value),
      alert_offline: f.alert_offline.checked,
      alert_disk_pct: Number(f.alert_disk_pct.value),
    };
    await api('PATCH', `/api/hosts/${encodeURIComponent(S.detail.id)}`, { policy });
    toast('Policy saved.');
  });
}

async function renderHostActivity() {
  const events = await api('GET', `/api/events?host=${encodeURIComponent(S.detail.id)}`);
  $('#p-activity').innerHTML = `<div class="card" id="host-events">${events.map(eventHtml).join('') || '<p class="muted empty">No activity yet.</p>'}</div>`;
}

// ---------------------------------------------------------------- terminal
function renderTermBar() {
  const bar = $('#term-bar');
  if (!bar) return;
  const d = S.detail;
  bar.innerHTML = `<span class="muted small">Root shell on <b>${esc(host().name)}</b> via agent · try <code>htop</code>, <code>btop</code>, <code>journalctl -f</code></span>
    <button id="term-restart" ${d.sid ? 'disabled' : ''}>New session</button>`;
  $('#term-restart').onclick = () => { closeTerminal(); openTerminal(); };
}

function openTerminal() {
  const d = S.detail;
  const term = new Terminal({ cursorBlink: true, fontSize: 13, fontFamily: 'ui-monospace, Menlo, Consolas, monospace', scrollback: 5000, theme: { background: '#000000' } });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open($('#terminal'));
  fit.fit();
  d.term = term; d.fit = fit; d.sid = uuid();
  if (!host().online) term.write('\x1b[31mHost is offline.\x1b[0m\r\n');
  if (!wsSend({ type: 'term_open', sid: d.sid, host_id: d.id, cols: term.cols, rows: term.rows })) {
    term.write('\x1b[31m[hub connection not ready — click New session once connected]\x1b[0m\r\n');
    d.sid = null;
  }
  term.onData((data) => d.sid && wsSend({ type: 'term_input', sid: d.sid, data }));
  term.onResize(({ cols, rows }) => d.sid && wsSend({ type: 'term_resize', sid: d.sid, cols, rows }));
  d.ro = new ResizeObserver(() => { if (d.tab === 'terminal') fit.fit(); });
  d.ro.observe($('#terminal'));
  renderTermBar();
}

function closeTerminal() {
  const d = S.detail;
  if (!d?.term) return;
  if (d.sid) wsSend({ type: 'term_close', sid: d.sid });
  d.ro?.disconnect();
  d.term.dispose();
  d.term = null; d.sid = null;
  $('#terminal')?.replaceChildren();
}

// ---------------------------------------------------------------- approvals / activity / add / settings
async function viewApprovals() {
  S.view = 'approvals';
  const { pending, recent } = await api('GET', '/api/approvals');
  S.approvals = pending;
  renderBadge();
  app.innerHTML = `<h1>Approvals</h1><div class="stack" style="margin-top:16px">
    ${pending.map((a) => `<div class="banner row spread"><span>⚠️ <a href="#/host/${encodeURIComponent(a.host_id)}"><b>${esc(a.host_name)}</b></a>: ${esc(a.kind)} — ${esc(a.reason)} <span class="muted">(${ago(a.created_at)})</span></span>
      <span class="row"><button class="primary" data-approve="${a.id}">Approve</button><button data-deny="${a.id}">Deny</button></span></div>`).join('') || '<p class="muted">Nothing is waiting for approval.</p>'}
    <div class="card table-wrap"><h2>Recent decisions</h2><table><thead><tr><th>Host</th><th>Action</th><th>Decision</th><th>By</th><th>When</th></tr></thead><tbody>
      ${recent.map((a) => `<tr><td>${esc(a.host_name)}</td><td>${esc(a.kind)}</td><td class="${a.status === 'approved' ? 'ok' : 'err'}">${esc(a.status)}</td><td>${esc(a.decided_by)}</td><td>${when(a.decided_at)}</td></tr>`).join('')}
    </tbody></table></div></div>`;
  bindApprovalButtons(app);
}

const eventHtml = (e) => `<div class="event"><span class="muted small">${when(e.created_at)}</span><span class="${e.level === 'error' ? 'err' : e.level === 'warn' ? 'warn' : ''}">${md(e.message)}</span></div>`;

async function viewActivity() {
  S.view = 'activity';
  const events = await api('GET', '/api/events');
  app.innerHTML = `<h1>Activity</h1><div class="card" id="events" style="margin-top:16px">${events.map(eventHtml).join('') || '<p class="muted empty">No activity yet.</p>'}</div>`;
}
function prependEvent(box, e) {
  if (!box) return;
  box.querySelector('.empty')?.remove();
  box.insertAdjacentHTML('afterbegin', eventHtml(e));
}

function viewAdd() {
  S.view = 'add';
  app.innerHTML = `<h1>Add a host</h1><div class="card stack" style="margin-top:16px;max-width:860px">
    <p>Installs natively as a system package / daemon on Linux (<b>.deb</b> on Debian, Ubuntu & Raspberry Pi OS; native systemd/OpenRC service on Fedora/RHEL, Arch, openSUSE & Alpine). No Docker required on your servers — the agent only makes an <b>outbound</b> connection to this hub.</p>
    <ol><li>Click <b>Generate install command</b> (single-use, valid 24 hours).</li><li>Run it on the Linux machine as root.</li><li>The host appears on the dashboard within seconds and auto-updates whenever the hub updates.</li></ol>
    <div class="row">
      <input id="label" placeholder="Label (optional, e.g. rpi4-garage)">
      <button class="primary" id="gen">Generate install command</button>
      <a class="btn" href="/agent/update-center-agent.deb" download>⬇ Download .deb</a>
    </div>
    <div id="cmd"></div>
    <p class="muted small">Make sure the URL in the command is reachable from the server. Set <code>PUBLIC_URL</code> on the hub (and use HTTPS) for servers on the internet.</p></div>`;
  $('#gen').onclick = run(async () => {
    const r = await api('POST', '/api/enroll-tokens', { label: $('#label').value });
    const box = (title, cmd, i) => `<h3>${title}</h3><div class="copy-box"><code>${esc(cmd)}</code><button data-copy="${i}">Copy</button></div>`;
    $('#cmd').innerHTML = `<div class="stack">${box('Option A — One-line installer (installs .deb on Debian/Ubuntu/RPi OS, native service elsewhere)', r.command, 0)}
      ${box('Option B — Direct .deb package install (Debian / Ubuntu / Raspberry Pi OS)', r.deb_command, 1)}
      <p class="muted small">The enrollment token works once. Once connected, the agent runs natively and updates automatically.</p></div>`;
    for (const b of document.querySelectorAll('[data-copy]')) {
      b.onclick = run(async () => { await copyText([r.command, r.deb_command][b.dataset.copy]); toast('Copied.'); });
    }
  });
}

function viewSettings() {
  S.view = 'settings';
  app.innerHTML = `<h1>Settings</h1><div class="grid2" style="margin-top:16px">
    <form class="card stack" id="pw"><h2>Change password</h2>
      <label class="field">Current password <input type="password" name="old" autocomplete="current-password" required></label>
      <label class="field">New password <input type="password" name="new" autocomplete="new-password" minlength="10" required></label>
      <div><button class="primary">Change password</button></div></form>
    <div class="card stack"><h2>Signed in as ${esc(S.user.username)}</h2>
      <p class="muted">Bundled agent: <code>v${esc(S.agentVersion)}</code>${S.agentSha ? ` (<code>${esc(S.agentSha.slice(0, 7))}</code>)` : ''}. Connected hosts auto-update when a new agent is pushed (unless disabled in host Policy).</p>
      <p class="muted">Discord bot, webhook and public URL are configured in the hub's <code>.env</code> file — see README.</p>
      <div><button id="logout">Sign out</button></div></div></div>`;
  $('#pw').onsubmit = run(async (e) => {
    e.preventDefault();
    await api('POST', '/api/password', { old: e.target.old.value, new: e.target.new.value });
    toast('Password changed — please sign in again.');
    S.user = null; S.ws?.close(); route();
  });
  $('#logout').onclick = run(async () => { await api('POST', '/api/logout'); S.user = null; S.ws?.close(); location.hash = '#/'; route(); });
}

run(route)();
// Keep "x ago" labels fresh.
setInterval(() => { if (S.view === 'hosts') renderHostGrid(); }, 30_000);
