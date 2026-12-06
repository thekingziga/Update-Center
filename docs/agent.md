# Installing the agent on a server

Install the native agent on **every Linux machine you want to manage** (VPS, Raspberry Pi, home server).
It runs directly on Linux as a native system package / service (no Docker required on managed servers) and opens one **outbound** connection to the hub — no ports to open, works behind NAT / home routers.

- [Before you start](#before-you-start)
- [Option A — One-line installer (recommended)](#option-a--one-line-installer-recommended)
- [Option B — Direct `.deb` package (Debian / Ubuntu / Raspberry Pi OS)](#option-b--direct-deb-package-debian--ubuntu--raspberry-pi-os)
- [Building a standalone `.deb` offline](#building-a-standalone-deb-offline)
- [Checking that it works](#checking-that-it-works) · [Updating](#updating-the-agent) · [Uninstalling](#uninstalling) · [Moving to a new hub](#moving-to-a-new-hub) · [Troubleshooting](#troubleshooting)

## Before you start

- The hub is running ([hub.md](hub.md)) and its `PUBLIC_URL` is reachable **from the server**.
  Test on the server: `curl -I http://YOUR-HUB:8080/install.sh` (or your https URL) → `HTTP/1.1 200`.
- You have root (`sudo`) on the server.
- In the hub UI open **Add host → Generate install command**. The token inside the command
  **works once** and **expires after 24 hours** — generate a new one for every server.

Supported systems:

| Distribution | Package / Service | Notes |
|---|---|---|
| Debian 10+, Ubuntu 20.04+, Raspberry Pi OS | `.deb` package (`update-center-agent`) + systemd | `Architecture: all` — works on `amd64`, `arm64`, and `armhf` |
| Fedora, RHEL / Rocky / Alma 8+, CentOS Stream | Native systemd service (`uc-agent`) | Reboot detection uses `needs-restarting` (`dnf-utils`) |
| Arch Linux, Manjaro | Native systemd service (`uc-agent`) | Uses `checkupdates` (`pacman-contrib`) when installed |
| openSUSE Leap / Tumbleweed | Native systemd service (`uc-agent`) | |
| Alpine | Native OpenRC service (`/etc/init.d/uc-agent`) | Configured and started automatically |

The agent needs **python3** (standard library only — preinstalled on Debian/Ubuntu/Raspberry Pi OS; installed automatically otherwise).

## Option A — One-line installer (recommended)

Copy the command from **Add host** and run it on the server:
```bash
curl -fsSL https://hub.example.com/install.sh | sudo sh -s -- --hub https://hub.example.com --token AbCdEf...
```
What it does:
1. Installs `python3` if missing.
2. On Debian/Ubuntu/Raspberry Pi OS, downloads `/agent/update-center-agent.deb` directly from the hub and installs the `update-center-agent` `.deb` package (`dpkg -i`). On other distros, installs `/opt/update-center/uc-agent.py` and `/usr/local/bin/uc-agent`.
3. Enrolls the server with the one-time token and stores its secret in `/etc/update-center/agent.json` (mode `600`).
4. Enables and starts the service (`systemd`, `OpenRC`, or `cron` fallback).

No `curl`? Use `wget -qO- https://hub.example.com/install.sh | sudo sh -s -- --hub … --token …`.

## Option B — Direct `.deb` package (Debian / Ubuntu / Raspberry Pi OS)

Every running hub dynamically generates and serves a signed-clean `Architecture: all` `.deb` package at `/agent/update-center-agent.deb` (you can also click **⬇ Download .deb** in **Add host**):

```bash
curl -fsSL https://hub.example.com/agent/update-center-agent.deb -o /tmp/uc-agent.deb
sudo apt-get install -y /tmp/uc-agent.deb && rm -f /tmp/uc-agent.deb
sudo uc-agent enroll --hub https://hub.example.com --token AbCdEf...
sudo systemctl enable --now uc-agent
```

## Building a standalone `.deb` offline

You can also build `dist/update-center-agent_<version>_all.deb` directly from the repository on any OS (Node.js ≥ 22, no `dpkg-deb` needed):
```bash
npm run build:deb
# or: ./agent/build-deb.sh
```

## Checking that it works

- The server appears on the hub dashboard within seconds with a green dot.
- Check from CLI:
  ```bash
  uc-agent status
  systemctl status uc-agent
  journalctl -u uc-agent -f
  ```

## Updating the agent

- **Automatic (default):** whenever the hub is updated with a newer `agent/uc-agent.py` (checked by SHA-256 + version), connected agents automatically download, `py_compile`-verify, atomically replace themselves, and restart in-place (`os.execv`). Toggleable per host in **Policy → Automatically update agent**.
- **By command (Web UI):** click **⬆ Update agents** on the dashboard, **Update agent** / **Re-sync agent** on a host page, or **Bulk actions → Update agent**.
- **By command (Discord):** `/update-agent host:all` or `/update-agent host:<name>`.
- **By command (Linux CLI):**
  ```bash
  sudo uc-agent update          # or: sudo uc-agent update --force
  ```

## Uninstalling

1. In the hub: open the host → **Remove** (revokes the agent's secret immediately).
2. On the server:
   - Debian / Ubuntu / Raspberry Pi OS (`.deb`): `sudo apt-get purge -y update-center-agent`
   - Any distro: `curl -fsSL https://hub.example.com/install.sh | sudo sh -s -- --uninstall`

## Moving to a new hub

Delete the old enrollment and enroll again with a token from the new hub:
```bash
sudo rm /etc/update-center/agent.json
sudo uc-agent enroll --hub https://NEW-HUB --token NEW-TOKEN
sudo systemctl restart uc-agent
```

## Troubleshooting

| Symptom (in the agent log) | Fix |
|---|---|
| `enrollment failed: 403 … invalid, used or expired` | Generate a new command in **Add host** — each token works once, for 24 h. |
| `connection lost: [Errno 111] Connection refused` / timeouts | Hub URL not reachable from the server: check `PUBLIC_URL`, firewall, DNS. The agent retries automatically. |
| `CERTIFICATE_VERIFY_FAILED` | The hub's HTTPS certificate isn't trusted (self-signed?). Use Caddy/Let's Encrypt or Tailscale with http. |
| `hub rejected credentials … host removed?` | The host was removed in the UI. Re-enroll (see *Moving to a new hub*). |
| `WARNING: hub URL is not HTTPS` | Fine on a LAN/VPN; use HTTPS over the internet. |
| Updates list stays empty on Arch | `sudo pacman -S pacman-contrib` (provides `checkupdates`). |
| "Security only" fails on Debian/Ubuntu | `sudo apt install unattended-upgrades`. |
