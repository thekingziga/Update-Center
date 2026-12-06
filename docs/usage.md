# Using Update Center

## Dashboard (Hosts)
Summary bar (total hosts, online, pending updates, reboots needed) plus one card per server: online dot, uptime, OS, CPU / RAM / disk bars, Raspberry Pi temperature and badges:
`N updates · M security`, `reboot required`, `approval pending`, `failed unit(s)`, `auto 04:00`.

- **Check all** / **Update all** — check or install updates on every visible online host.
- **Filter & Tags** — search by name/OS/IP or click a `#tag` pill to filter hosts.
- **Bulk actions** — select multiple hosts to check updates, install full/security updates, clean packages, self-update agents, reboot, or run a root shell command across all selected servers at once.
- **⬆ Update agents** — appears automatically when any online host is running an older agent version than the hub.

Click a card to open the host.

## Host page

Buttons at the top:

| Button | What happens |
|---|---|
| **Check updates** | Refreshes the package list (`apt-get update` + simulation; dnf/pacman/zypper/apk equivalents) |
| **Update now** | Full upgrade (apt: `apt-get --with-new-pkgs upgrade` + `autoremove`), output streams live in **Jobs** |
| **Security only** | Only security updates (apt via `unattended-upgrade`, dnf `--security`, zypper security patches) |
| **🕒 Schedule reboot** | Schedule a one-time reboot (+5m, +15m, +1h, Tonight 03:00, or exact date/time); cancellable from the host banner |
| **Reboot** / **⏻ Power off** | Reboots or shuts down after confirmation; notifies when back online (or after 10 min if not) |
| **Remove** | Deletes the host from the hub and revokes its agent secret |
| ✎ / `# Tags` | Rename the host or edit its tags |

Tabs:
- **Overview** — system info (OS, kernel, CPU, memory, IPs, virtualization), live CPU/RAM charts (last hour),
  load/swap/network/temperature, disks, top processes, failed systemd units, Docker containers.
- **Updates** — every pending package with installed → available version and security badge. Select specific packages for **Update selected**, **Hold / Unhold** packages (`apt` / `zypper`), or run **Clean / Autoremove**.
- **Services** — search and filter systemd/OpenRC services, `Start`, `Stop`, `Restart`, `Enable`/`Disable` on boot, and view `journalctl` unit logs.
- **Docker** — inspect containers, `Start`, `Stop`, `Restart`, `Pull` latest image, `Remove`, view container logs, or run `Prune unused`.
- **Processes** — sort processes by CPU% or MEM%, filter by user/command/PID, and send `SIGTERM` or `SIGKILL`.
- **Terminal** — a full root shell in the browser. Everything works: `htop`, `bashtop`/`btop`, `nano`, `vim`,
  `journalctl -f`, `docker ps`… Closing the tab or leaving the page ends the session. **New session** starts a fresh one.
- **Jobs** — history of upgrades, reboots and commands with full output, plus **Clear completed** to tidy finished entries. The **Run** box executes any shell
  command as root (`sh -c`, 1 hour timeout) and streams the output.
- **Policy** — automation for this host (below).
- **Activity** — everything that happened to this host.

## Policies (automation)

| Setting | Meaning |
|---|---|
| Install updates automatically | Run an upgrade on a visual **days + time** schedule or a custom 5-field **cron** expression (`TZ`). Missed slots within 60 minutes still run once. |
| Security updates only / Autoremove | Limit scheduled runs to security updates; optionally run `autoremove` after full upgrades. |
| Excluded packages & hooks | Skip listed packages during upgrades, and run optional **pre-update** (aborts on non-zero exit) and **post-update** shell commands. |
| When an update needs a reboot | **Ask me first** → approval in Discord + web; **Maintenance window** (e.g. `03:00–05:00`) → queues reboot until the window opens; **Reboot automatically** → immediately; **Never** → notify only. |
| Standalone scheduled reboots | Reboot on chosen days/time or cron expression, optionally **only when a reboot is required**. |
| Check for new updates every N hours | How often the hub asks the agent to refresh the package list (default 6). |
| Notify when the host goes offline | Alert after 2 minutes without connection, and again when it's back. |
| Disk usage alert at % | Alert once when any disk reaches this level (0 = off); re-arms when it drops 5 % below. |

Suggested setups:
- **Raspberry Pi at home:** daily 04:00, all updates, reboot = *Ask me first*.
- **Production VPS:** daily 03:30, security only, reboot = *Ask me first*; run full updates manually.
- **Test box:** daily, all updates, reboot = *Reboot automatically*.

## Approvals
The **Approvals** page (badge in the menu) lists pending requests with **Approve / Deny** and a history of decisions.
The same requests appear as a banner on the host page and as buttons in Discord — whoever answers first wins.

## Activity
Global log of everything: updates found, jobs started/finished (and by whom: `web:admin`, `discord:ziga`,
`schedule`, `policy`, `approval:…`), terminals opened, offline/online, disk alerts.

## Settings
Change your password (signs out all sessions) and sign out.
