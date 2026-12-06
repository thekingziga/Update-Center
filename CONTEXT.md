# Project Context — Update Center (Linux fleet manager)

> **For any AI agent / new chat:** read this file first, then `AGENTS.md`.
> Keep it updated: append to the **Conversation log** at the end of every session
> (what user asked, what was decided, what was built, what is next).
> Raw chat transcripts are auto-copied to `.context/transcripts/` (Claude Code Stop hook).

## Owner
- Ziga (GitHub: thekingziga). Runs several Ubuntu/Debian VPS + Raspberry Pi 4.
- Wants **all context and conversations saved to files** so any agent/chat can continue.

## Goal (user's words, condensed)
A self-hosted website + agent to manage any Linux distro:
- Install an agent on every VPS / RPi; it connects to the website → full control.
- SSH-like web terminal (run `bashtop`/`htop` etc.), updates, reboots, system info.
- Auto updates, auto reboot, per-host policies.
- Discord notifications **and** a Discord bot to manage hosts.
  Example: auto-update runs, policy is "ask before reboot" → bot asks in Discord
  with Approve/Deny buttons.
- "And much more" — add useful extras (alerts, docker, failed services…).

## Architecture (decided)
```
 Browser ──HTTPS/WSS──┐
 Discord bot ─────────┤  HUB  (Node.js, server/)  ── SQLite (data/hub.db)
                      │
 Agents ──outbound WSS┘  (Python 3 stdlib only, agent/uc-agent.py, runs as root via systemd)
```
- **Agents connect outbound** → works behind NAT (RPi at home), no open ports on servers.
- **Hub**: Node ≥22 (uses built-in `node:sqlite`, `node:crypto`). Deps: `ws`, `discord.js`, `@xterm/*`.
  No build step; vanilla JS frontend in `public/`.
- **Agent**: single Python 3 file, zero deps (own minimal WebSocket client), because python3
  is present on every Debian/Ubuntu/RPi OS. Uses `pty` for the terminal.
- Package managers supported: apt (primary), dnf/yum, pacman, zypper, apk.
- Hub owns schedules/policies (single source of truth). Agent only executes.
- TLS: put hub behind Caddy (auto HTTPS) — see README.

## Security model (important — agent = root on every server)
- Web login: username + scrypt password, session cookie HttpOnly + SameSite=Strict, login rate limit.
- Browser WS checks Origin. Mutating API requires JSON content-type (CSRF defense with SameSite).
- Agent enrollment: single-use enrollment token (24h). Agent then gets its own random secret;
  hub stores only SHA-256 hashes of all tokens.
- Discord: only user IDs in `DISCORD_ALLOWED_USERS` may run commands/press buttons.
- Hub compromise = root on all hosts → keep hub private (Tailscale/VPN or strong password + HTTPS).

## Reboot policy logic
After any upgrade job finishes and reboot is required:
- `auto` → reboot immediately · `ask` → approval (Discord buttons + web banner) · `never` → just notify.

## Status / Roadmap
See README "Roadmap". Done = MVP (see log). Next ideas: TOTP 2FA, multi-user/roles,
per-host maintenance windows for reboots, Prometheus export, file manager, backups,
Discord `/run` (gated), agent self-update.

---
## Conversation log
### 2026-10-04 — Session 1
- User asked: save all context to files for reuse by any agent; build website + agent
  for managing Linux servers (terminal, updates, reboots, auto-update/reboot, Discord
  notifications + bot with ask-before-reboot), "and much more".
- Decisions: Node hub + Python stdlib agent, outbound WS, SQLite, Discord via discord.js,
  context kept in CONTEXT.md + AGENTS.md + auto transcript copy hook.
- Built MVP (v0.1.0): hub (`server/*.js`), web UI (`public/`), agent + installer (`agent/`),
  README with Caddy/Discord/systemd setup, `.env.example`.
- Context saving: `CONTEXT.md` (this), `AGENTS.md`, `CLAUDE.md` (imports both),
  `.claude/settings.json` Stop hook → `scripts/save-transcript.py` writes
  `.context/transcripts/<session>.md` (readable) + `.jsonl` (raw, gitignored).
  Memory notes also saved in Claude's memory dir.
- Tested (macOS hub + Debian 12 container agent via colima): setup/login/rate-limit, CSRF (JSON-only),
  WS Origin check, single-use enrollment, install.sh, metrics, apt update list w/ security flags,
  upgrade job streaming, upgrade→reboot-required→`ask` approval→approve (double-approve rejected),
  scheduled auto-update→`auto` reboot, web terminal (real root shell, resize), exec jobs + exit codes,
  offline alert. Not tested live: Discord bot (needs user's token), real reboot (containers can't),
  dnf/pacman/zypper/apk parsers (written, untested).
- Fixed during testing: hosts not loading right after login; hidden badge showing "0".
- Next steps for user: deploy hub (VPS or home box) behind Caddy/Tailscale, create Discord bot,
  install agents. Then roadmap items (TOTP first).

### 2026-10-04 — Session 2
- User asked: Docker images pushed to Docker Hub, docker compose, full guides for each part,
  publish everything to GitHub as a new nice repo. Decisions (asked): public repo, English-only
  docs, name `update-center` → github.com/thekingziga/update-center, images
  `thekingziga/update-center-hub` + `thekingziga/update-center-agent` (multi-arch amd64/arm64/armv7).
- Hub image: `Dockerfile` (node:22-alpine for armv7 support, non-root, /data volume, healthcheck). `docker-compose.yml`
  with optional `https` profile (Caddy, `deploy/Caddyfile`, DOMAIN in .env).
- Agent image = privileged launcher (`agent/Dockerfile`, `agent/docker-entrypoint.sh`): needs
  `--privileged --pid host`, writes agent to host via nsenter and runs it in host namespaces with
  host python3; refuses if native `uc-agent` service is active. Sets `UC_DETACH_JOBS=1` → agent runs
  upgrade commands through `systemd-run --pipe --wait` so a Docker restart can't kill dpkg.
  `agent/docker-compose.yml` for compose usage. "Add host" UI shows script + docker command
  (`AGENT_IMAGE` env).
- Docs: `docs/hub.md`, `agent.md`, `discord.md`, `usage.md`, `security.md`, `development.md`;
  README rewritten with screenshots (`docs/img`, taken with headless Chrome via CDP).
- GitHub extras: MIT LICENSE (my default choice), CI workflow (syntax/compile/build), release
  workflow `docker.yml` (on `v*` tag; needs repo secrets DOCKERHUB_USERNAME/DOCKERHUB_TOKEN), issue template.
- Privacy: owner email removed from this file; `.context/transcripts/` gitignored (kept local only).
- Tested: hub image via compose (healthy, TZ works), agent container on colima VM (enrolled, real host
  info/disks, terminal, systemd-run wrapper output+exit code).
- Tooling installed on the Mac via brew: docker-buildx, docker-compose (colima has no Docker Desktop).
- Pushed to Docker Hub (from the Mac, buildx builder `uc-builder`): `thekingziga/update-center-hub`
  and `thekingziga/update-center-agent`, tags `0.1.0` + `latest`, platforms amd64/arm64/armv7.
  Verified the published hub image pulls and runs. Repo secrets for the release workflow
  are not set yet (user to add DOCKERHUB_USERNAME/DOCKERHUB_TOKEN); no git tag created yet.

### 2026-12-06 — Session 3
- User asked: compare the older local `Update_Center` (Next.js + Go auto-updater) folder against this
  GitHub repo, combine anything useful, audit for bugs/issues, verify everything builds and passes tests,
  and push to GitHub.
- Merged useful ideas from the older prototype:
  - Fleet summary stats bar on the Hosts dashboard (total hosts, online, pending updates, reboots needed).
  - Clear completed jobs button (`DELETE /api/hosts/:id/jobs`) in host Jobs tab.
  - Clipboard copy fallback (`textarea` + `execCommand`) for non-HTTPS LAN access.
  - Graceful `SIGINT`/`SIGTERM` shutdown in `server/index.js` (closes Discord client, WS, HTTP, SQLite).
  - Startup sweep for orphaned `running` jobs (`failOrphanedJobs`) after a hub restart.
  - Agent upgrade timeout (`UPGRADE_TIMEOUT`, default 3600s) with timeout message logging, improved
    `/etc/os-release` parsing (quotes/comments/`NAME`+`VERSION_ID` fallback), and reliable `reboot_cmd()`
    checking `/run/systemd/system` before `systemctl reboot` with `reboot`/`shutdown -r now` fallbacks.
- Fixed critical & subtle bugs discovered during audit:
  - **Web UI (`public/app.js`)**: `api()` omitted `Content-Type: application/json` on non-GET requests
    without a body, breaking *Check all*, *Check updates*, *Remove host*, and *Sign out* with HTTP 415;
    `crypto.randomUUID()` crashed terminal open on non-HTTPS LAN URLs (added `crypto.getRandomValues`
    fallback); `navigator.clipboard.writeText()` crashed on non-HTTPS URLs; `host_removed` now prunes
    pending approvals and redirects if viewing the removed host; fixed job log placeholder/title live updates
    and live host Activity tab updates.
  - **Hub (`server/*.js`)**: implemented missing failed-systemd-unit alerts advertised in README;
    `parseCookies` no longer throws `URIError` on malformed cookies; `authenticateAgent` uses
    `timingSafeEqual`; `isOnline` checks `readyState === 1`; `startJob` checks `sendToAgent` result;
    `DELETE /api/hosts/:id` cleans up `history` and `offlineTimers`; case-insensitive host name uniqueness
    on enroll & rename (preserving `-1` suffixes); logout cookie preserves `Secure` flag on HTTPS;
    `scheduler.js` prunes expired sessions and enrollment tokens; safe URL/param decoding and HEAD support.
  - **Agent (`agent/uc-agent.py`, `agent/install.sh`)**: `Metrics.net()` uses `time.monotonic()` and clamps
    negative deltas; `job_upgrade()` computes accurate upgraded package count (handles `security_only` and
    held-back packages); closed WebSocket sockets on error/reconnect; exact case-sensitive
    `Sec-WebSocket-Accept` check and IPv6 Host header brackets; `os._exit(127)` guard in `term_open` child;
    `\040` unescaping in `/proc/mounts`; `/run/reboot-required.pkgs` fallback; `install.sh` arg validation
    and `DEBIAN_FRONTEND=noninteractive`.
  - **Security & hygiene**: patched 2 high-severity transitive npm vulnerabilities (`ws`, `undici`) via
    `npm audit fix`; added `.gitattributes` to enforce LF line endings for shell/Python scripts.
- Added automated test suites (`test/hub.test.js` via `node:test`, `test/test_agent.py` via `unittest`)
  wired into `package.json` (`npm test`). All syntax checks and tests pass.
  (Note: `.github/workflows/ci.yml` was left untouched on push because the PAT lacks `workflow` scope;
  add `npm test` and `python -m unittest discover -s test -v` to CI if desired.)

### 2026-12-06 — Session 4 (v0.2.0)
- User asked: sync local `Update_Center` workspace folder with the GitHub repo (removing old Next.js + Go
  prototype), and build full agent management, Linux controls, flexible update/reboot schedules,
  maintenance windows, and all needed options.
- Workspace: replaced `D:\Users\zigav\Documents\PROJECT\Update_Center` with the GitHub git repo (`main`).
- Built v0.2.0 features across hub, Python agent, installer, Discord bot, and web UI:
  - **Scheduling & maintenance windows (`server/cron.js`, `server/scheduler.js`, `server/db.js`)**:
    - Zero-dependency 5-field POSIX cron parser/matcher (`*`, ranges, steps, lists, month/day names, macros).
    - Auto-updates support both visual day/time picker and custom cron expressions.
    - Post-upgrade reboot modes: `ask`, `window` (queues reboot until `reboot_window_start`–`reboot_window_end`,
      supporting overnight spans like `23:00–05:00`), `auto`, and `never`.
    - Standalone recurring scheduled reboots (days+time or cron, with optional `reboot_only_if_needed`).
    - One-time scheduled reboot (`POST / DELETE /api/hosts/:id/schedule-reboot`) with quick UI presets,
      datetime picker, host banner, and Discord `/schedule-reboot`.
  - **Advanced package controls**:
    - Selective single/multi-package upgrades from the Updates tab (`packages` param).
    - Package `hold` / `unhold` UI (`apt-mark`, `zypper locks`) + `autoremove` toggle & standalone cleanup job.
    - `exclude_packages` (with temporary hold/unhold on apt/zypper, `--exclude` on dnf, `--ignore` on pacman)
      and `pre_update_cmd` / `post_update_cmd` hooks in host Policy.
  - **Linux & Docker management (`rpc` / `rpc_res` over agent WS)**:
    - **Services tab**: list/filter systemd & OpenRC services, start/stop/restart/enable/disable, view unit logs.
    - **Docker tab**: list containers, start/stop/restart/pull/remove, view container logs, `docker system prune`.
    - **Processes tab**: sort by CPU% or MEM% (with BusyBox `ps` fallback), search, send `SIGTERM`/`SIGKILL`
      (guards against PID 1 and agent PID).
    - **Power controls**: host poweroff (`shutdown` job + Discord `/poweroff` with approval buttons).
  - **Agent & fleet management**:
    - One-click agent self-update (`agent_update` job: downloads `/agent/uc-agent.py`, verifies with
      `py_compile`, atomically replaces itself, and restarts via `os.execv`), plus dashboard badge/button
      when connected hosts lag behind `BUNDLED_AGENT_VERSION`.
    - Multi-init `agent/install.sh`: supports `systemd`, `OpenRC` (`/etc/init.d/uc-agent`), and `cron`
      (`@reboot` + 5-min watchdog) fallback.
    - Host `tags` (`#prod`, `#vps`, etc.) with dashboard tag filter, search, and `POST /api/bulk` multi-host
      actions (check, upgrade, security upgrade, clean, agent update, reboot, fleet shell command).
- Expanded `test/hub.test.js` and `test/test_agent.py` to cover cron/window logic, tags, policies, RPCs,
  selective upgrades, hooks/excludes, validation guards, and bulk actions; updated docs.

### 2026-12-06 — Session 5 (v0.2.1 — Docker & Automatic Agent Updates)
- User asked: ensure Docker is ready, confirm agents are ready, and make agents auto-update whenever a new
  update is pushed as well as by command.
- Built automatic push-based + command-based agent updates & Docker enhancements (v0.2.1):
  - **SHA-256 + version auto-update (`server/db.js`, `server/actions.js`, `server/agents.js`, `server/scheduler.js`)**:
    - Hub tracks `bundledAgent()` (`version` + 12-char SHA-256 of `agent/uc-agent.py`, auto-reloaded on mtime
      change). Agent reports `agent_version` + `agent_sha` in `hello`.
    - When `policy.auto_update_agent` is enabled (default `true`, global override `AUTO_UPDATE_AGENTS=0`),
      connected agents whose SHA/version differs from the hub automatically receive an `agent_update` job on
      connect and on scheduler ticks (skipping busy hosts, with a 5-min per-SHA cooldown guard).
  - **Update by command everywhere**:
    - Web UI: dashboard `⬆ Update agents`, host `Update agent` / `Re-sync agent`, bulk `Update agent`, and
      per-host Policy toggle.
    - Discord bot: `/update-agent host:<name|all> [force]`.
    - Server CLI (`/usr/local/bin/uc-agent` installed by both `install.sh` and `docker-entrypoint.sh`):
      `sudo uc-agent update [--force]`, `uc-agent status`, `uc-agent version`.
  - **Docker readiness**:
    - Fixed `agent/docker-entrypoint.sh` so container restarts/reboots do not overwrite a newer auto-updated
      `/opt/update-center/uc-agent.py` on the host with an older image copy (`UC_FORCE_SYNC=1` overrides).
    - Added optional `--profile autoupdate` (scoped Watchtower sidecar) in `docker-compose.yml`, `build: .`
      in `agent/docker-compose.yml`, and `scripts/release-docker.sh` for multi-arch Docker Hub publishing.
- Verified JS syntax, Python compile, shell syntax (`install.sh`, `docker-entrypoint.sh`, `release-docker.sh`),
  hub integration/scheduler tests, and Python unit tests; pushed to GitHub.
- Pushed tag `v0.2.1` to trigger `.github/workflows/docker.yml` (run `47699181159`), which failed at
  `docker/login-action` because `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` Actions secrets are not set yet
  (and this Windows PC has neither Docker Desktop nor WSL installed). Next step for user: add those two
  secrets in GitHub Settings → Secrets → Actions and click "Re-run all jobs" on the `v0.2.1` workflow run
  (also update `python-version` from `"3.9"` to `"3.12"` in `.github/workflows/ci.yml` via GitHub UI since
  `ubuntu-latest` 24.04 dropped prebuilt Python 3.9).

### 2026-12-06 — Session 6 (v0.2.2 — Hub-only Docker & Native `.deb` Agent Package)
- User confirmed the GitHub Actions Docker Hub push succeeded, and asked: keep **only the Hub** in Docker —
  agents should NOT run in Docker, they should be normal `.deb` packages / native Linux apps.
- Changes (v0.2.2):
  - **Removed Docker agent**: deleted `agent/Dockerfile`, `agent/docker-compose.yml`, and
    `agent/docker-entrypoint.sh`; removed `docker_command` and `AGENT_IMAGE` from API, UI, `.env.example`,
    `scripts/release-docker.sh`, and docs.
  - **Dynamic native `.deb` package builder (`server/deb.js`, `scripts/build-deb.js`, `agent/build-deb.sh`)**:
    - Pure Node.js zero-dependency `ar` + `ustar` `.deb` generator builds `update-center-agent_<version>_all.deb`
      (`Architecture: all` — works on `amd64`, `arm64`, and `armhf` Debian/Ubuntu/Raspberry Pi OS) containing
      `/opt/update-center/uc-agent.py`, `/usr/local/bin/uc-agent`, `uc-agent.service`, and `postinst` /
      `prerm` / `postrm` maintainer scripts.
    - Served live by the Hub at `/agent/update-center-agent.deb` (and buildable offline via `npm run build:deb`
      or `./agent/build-deb.sh`).
  - **Upgraded installer & UI**:
    - `agent/install.sh` automatically installs the `.deb` via `dpkg -i` on Debian/Ubuntu/RPi OS (so `dpkg`/`apt`
      tracks `update-center-agent`, and `--uninstall` purges it cleanly), while installing native `systemd` /
      `OpenRC` / `cron` services on Fedora, Arch, openSUSE, and Alpine.
    - **Add host** page in Web UI now offers: Option A (universal one-line native installer), Option B (direct
      `.deb` `apt-get install` snippet), and a **⬇ Download .deb** button.
