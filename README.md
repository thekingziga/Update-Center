<div align="center">

<img src="public/favicon.svg" width="72" alt="">

# Update Center

**Self-hosted control panel for all your Linux servers.**
Web terminal · updates · reboots · auto-update policies · alerts · Discord bot that asks before rebooting.

[![CI](https://github.com/thekingziga/update-center/actions/workflows/ci.yml/badge.svg)](https://github.com/thekingziga/update-center/actions/workflows/ci.yml)
[![Docker Hub](https://img.shields.io/docker/v/thekingziga/update-center-hub?label=docker&sort=semver)](https://hub.docker.com/r/thekingziga/update-center-hub)
![Platforms](https://img.shields.io/badge/platforms-amd64%20%7C%20arm64%20%7C%20armv7-blue)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

<img src="docs/img/dashboard.png" alt="Dashboard" width="900">

</div>

---

You have a few VPSes, a Raspberry Pi and a home server. Update Center lets you manage all of them from one
web page — and from Discord:

- 🖥️ **Dashboard & fleet actions** — every server at a glance: online status, tags, CPU / RAM / disk, temperature, pending updates, reboot needed, plus multi-host bulk updates & shell commands.
- 💻 **Web terminal** — a real root shell in your browser. `htop`, `btop`, `vim`, `journalctl -f` — everything works.
- 📦 **Updates & holds** — see every pending package (security flagged); *Update now*, *Security only*, *Update selected*, *Hold / Unhold*, *Autoremove*, *Update all hosts*.
- 🔁 **Reboots & power** — immediate reboot, one-time scheduled reboot, recurring scheduled reboots, maintenance windows (`03:00–05:00`), poweroff, and notifications when the server is back.
- ⏰ **Rich policies per host** — visual day/time picker or custom 5-field cron, security-only, autoremove, excluded packages, pre/post-update hooks, and reboot behavior (**ask me first**, **maintenance window**, **auto**, or **never**).
- ✅ **Approvals** — "ask me first" sends you a Discord message with **Approve / Deny** buttons (and a banner in the web UI).
- ⚙️ **Linux & Docker controls** — manage systemd/OpenRC services (start/stop/restart/enable + `journalctl` logs), Docker containers (start/stop/restart/pull/remove/prune + logs), processes (sort by CPU/RAM + kill), and automatic or one-click agent self-updates.
- 🔔 **Alerts** — host offline / back online, disk almost full, new updates, failed upgrades, failed systemd units.
- 🤖 **Discord bot** — `/hosts`, `/status`, `/check`, `/update`, `/reboot`, `/schedule-reboot`, `/poweroff`, `/update-agent`, `/approvals`.
- 🐧 **Any distro & init** — apt (Debian, Ubuntu, Raspberry Pi OS), dnf/yum, pacman, zypper, apk; systemd, OpenRC, or cron.
- 🔒 **No open ports on your servers** — agents connect *out* to the hub; works behind NAT/home routers.

## How it works

```
                       ┌──────────────────────────────┐
  Browser ──HTTPS────► │  HUB  (Docker / Node.js)     │ ◄──── Discord bot / webhook
                       │  web UI · API · scheduler    │
                       │  SQLite                      │
                       └──────────────▲───────────────┘
                                      │ outbound WebSocket (wss://)
          ┌───────────────────────────┼───────────────────────────┐
     ┌────┴─────┐               ┌─────┴────┐                ┌─────┴────┐
     │ agent    │               │ agent    │                │ agent    │
     │ VPS #1   │               │ VPS #2   │                │ RPi 4    │
     └──────────┘               └──────────┘                └──────────┘
```
- **Hub** — one instance in Docker (`thekingziga/update-center-hub`); website, API, schedules, Discord, and dynamic `.deb` package server.
- **Agent** — lightweight native Linux daemon (`.deb` package on Debian/Ubuntu/Raspberry Pi OS, or native systemd/OpenRC service on other distros) — **no Docker needed on your servers**.

## Quick start

**1. Start the hub** (any always-on machine with Docker):
```bash
git clone https://github.com/thekingziga/update-center.git && cd update-center
cp .env.example .env          # set PUBLIC_URL and TZ
docker compose up -d --build  # add --profile https (Caddy) and/or --profile autoupdate (Watchtower)
```
Open `http://<hub-ip>:8080` and create your admin account.

**2. Add servers:** *Add host* → **Generate install command** → run it on the Linux machine:
```bash
curl -fsSL https://hub.example.com/install.sh | sudo sh -s -- --hub https://hub.example.com --token <one-time-token>
```
…or install the `.deb` package directly on Debian / Ubuntu / Raspberry Pi OS:
```bash
curl -fsSL https://hub.example.com/agent/update-center-agent.deb -o /tmp/uc-agent.deb
sudo apt-get install -y /tmp/uc-agent.deb && rm -f /tmp/uc-agent.deb
sudo uc-agent enroll --hub https://hub.example.com --token <one-time-token>
sudo systemctl enable --now uc-agent
```

**3. Optional:** connect Discord, set auto-update policies — done.

## Documentation

| Guide | |
|---|---|
| 📘 [Installing the hub](docs/hub.md) | Docker Compose, automatic HTTPS with Caddy, `docker run`, Node.js + systemd, backup, updating |
| 🐧 [Installing the agent](docs/agent.md) | Native `.deb` package & universal installer, supported distros, auto-updates, uninstalling |
| 🤖 [Discord setup](docs/discord.md) | Webhook in 1 minute, or the full bot with commands and approval buttons |
| 🧭 [Using Update Center](docs/usage.md) | Dashboard, terminal, jobs, policies, approvals |
| 🔒 [Security](docs/security.md) | How it's protected and a hardening checklist |
| 🛠️ [Development](docs/development.md) | Project layout, local testing, building multi-arch images, releases |

## Screenshots

| Host overview | Web terminal |
|---|---|
| <img src="docs/img/host-overview.png" alt="Host overview"> | <img src="docs/img/terminal.png" alt="Web terminal"> |
| **Pending updates** | **Auto-update & reboot policy** |
| <img src="docs/img/updates.png" alt="Updates"> | <img src="docs/img/policy.png" alt="Policy"> |

## ⚠️ Security note

The agent runs as root and the web terminal is a root shell — **whoever controls the hub controls all your servers.**
Put the hub behind HTTPS (`--profile https`) or a VPN like Tailscale, use a strong password and limit Discord
commands to your own user ID. Details: [docs/security.md](docs/security.md).

## Roadmap
- [ ] TOTP two-factor login, multiple users with roles
- [x] Reboot maintenance windows & recurring/one-time scheduled reboots
- [x] Agent self-update from the hub, host groups/tags, fleet bulk actions
- [x] Service manager UI (systemd/OpenRC), unit log viewer, Docker & process controls
- [ ] Long-term metrics history, Prometheus export
- [ ] Telegram / ntfy / e-mail notifications

## License
[MIT](LICENSE)
