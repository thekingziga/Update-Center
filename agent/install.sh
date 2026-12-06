#!/bin/sh
# Update Center native Linux agent installer.
#   curl -fsSL https://HUB/install.sh | sudo sh -s -- --hub https://HUB --token TOKEN
# Installs the .deb package on Debian/Ubuntu/Raspberry Pi OS (when dpkg is available),
# or installs natively with systemd / OpenRC / cron on Fedora/RHEL, Arch, openSUSE, and Alpine.
# Re-running without --token updates the agent and restarts the service.
# Uninstall: sh install.sh --uninstall
set -eu

die() { echo "error: $*" >&2; exit 1; }

HUB="" TOKEN="" UNINSTALL=""
while [ $# -gt 0 ]; do
  case "$1" in
    --hub) [ $# -ge 2 ] || die "--hub requires a value"; HUB="$2"; shift 2 ;;
    --token) [ $# -ge 2 ] || die "--token requires a value"; TOKEN="$2"; shift 2 ;;
    --uninstall) UNINSTALL=1; shift ;;
    *) echo "unknown option: $1" >&2; exit 1 ;;
  esac
done

DIR=/opt/update-center
BIN=/usr/local/bin/uc-agent
CONF=/etc/update-center/agent.json
UNIT=/etc/systemd/system/uc-agent.service
OPENRC=/etc/init.d/uc-agent
CRONFILE=/etc/cron.d/uc-agent

[ "$(id -u)" = 0 ] || die "run as root (sudo)"

if [ -n "$UNINSTALL" ]; then
  systemctl disable --now uc-agent 2>/dev/null || true
  rc-service uc-agent stop 2>/dev/null || true
  rc-update del uc-agent default 2>/dev/null || true
  if command -v dpkg >/dev/null 2>&1 && dpkg -s update-center-agent >/dev/null 2>&1; then
    dpkg --purge update-center-agent >/dev/null 2>&1 || true
  fi
  rm -f "$CRONFILE" "$UNIT" "$OPENRC" "$BIN"
  pkill -f "$DIR/uc-agent.py run" 2>/dev/null || true
  rm -rf "$DIR" /etc/update-center
  systemctl daemon-reload 2>/dev/null || true
  echo "Update Center agent removed."; exit 0
fi

[ -n "$HUB" ] || die "--hub is required"
HUB="${HUB%/}"

if ! command -v python3 >/dev/null 2>&1; then
  echo "Installing python3…"
  if command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -y -q python3
  elif command -v dnf >/dev/null 2>&1; then dnf install -y python3
  elif command -v yum >/dev/null 2>&1; then yum install -y python3
  elif command -v pacman >/dev/null 2>&1; then pacman -Sy --noconfirm python
  elif command -v zypper >/dev/null 2>&1; then zypper -n install python3
  elif command -v apk >/dev/null 2>&1; then apk add --no-cache python3
  else die "python3 missing and no known package manager"; fi
fi

PY=$(command -v python3)
fetch() { if command -v curl >/dev/null 2>&1; then curl -fsSL "$1" -o "$2"; else wget -qO "$2" "$1"; fi; }

INSTALLED_DEB=0
if command -v dpkg >/dev/null 2>&1 && command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  TMP_DEB="/tmp/update-center-agent.$$.deb"
  if fetch "$HUB/agent/update-center-agent.deb" "$TMP_DEB" 2>/dev/null && dpkg -i "$TMP_DEB" >/dev/null 2>&1; then
    INSTALLED_DEB=1
  fi
  rm -f "$TMP_DEB"
fi

if [ "$INSTALLED_DEB" = "0" ]; then
  mkdir -p "$DIR" /usr/local/bin
  fetch "$HUB/agent/uc-agent.py" "$DIR/uc-agent.py.new"
  "$PY" -m py_compile "$DIR/uc-agent.py.new" || die "downloaded agent is invalid"
  mv "$DIR/uc-agent.py.new" "$DIR/uc-agent.py"
  chmod 700 "$DIR/uc-agent.py"
  rm -rf "$DIR/__pycache__"
  cat > "$BIN" <<EOF
#!/bin/sh
exec "$PY" "$DIR/uc-agent.py" "\$@"
EOF
  chmod 755 "$BIN"
fi

if [ ! -f "$CONF" ]; then
  [ -n "$TOKEN" ] || die "--token is required for the first install"
  "$PY" "$DIR/uc-agent.py" enroll --hub "$HUB" --token "$TOKEN"
fi

if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  if [ "$INSTALLED_DEB" = "0" ]; then
    cat > "$UNIT" <<EOF
[Unit]
Description=Update Center agent
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=$PY $DIR/uc-agent.py run
Restart=always
RestartSec=5
KillMode=process

[Install]
WantedBy=multi-user.target
EOF
    systemctl daemon-reload
  fi
  systemctl enable uc-agent >/dev/null 2>&1
  systemctl restart uc-agent
  if [ "$INSTALLED_DEB" = "1" ]; then
    echo "Agent installed via .deb package and running: systemctl status uc-agent"
  else
    echo "Agent installed and running (systemd): systemctl status uc-agent"
  fi
elif [ -x /sbin/openrc-run ] && command -v rc-service >/dev/null 2>&1; then
  cat > "$OPENRC" <<EOF
#!/sbin/openrc-run
description="Update Center agent"
command="$PY"
command_args="$DIR/uc-agent.py run"
command_background=yes
pidfile="/run/uc-agent.pid"
output_log="/var/log/uc-agent.log"
error_log="/var/log/uc-agent.log"
depend() { need net; }
EOF
  chmod 755 "$OPENRC"
  rc-update add uc-agent default >/dev/null 2>&1 || true
  rc-service uc-agent restart
  echo "Agent installed and running (OpenRC): rc-service uc-agent status"
else
  cat > "$DIR/ensure-running.sh" <<EOF
#!/bin/sh
pgrep -f "$DIR/uc-agent.py run" >/dev/null 2>&1 || nohup "$PY" "$DIR/uc-agent.py" run >>/var/log/uc-agent.log 2>&1 &
EOF
  chmod 700 "$DIR/ensure-running.sh"
  if [ -d /etc/cron.d ]; then
    cat > "$CRONFILE" <<EOF
@reboot root $DIR/ensure-running.sh
*/5 * * * * root $DIR/ensure-running.sh
EOF
    chmod 644 "$CRONFILE"
  fi
  pkill -f "$DIR/uc-agent.py run" 2>/dev/null || true
  "$DIR/ensure-running.sh"
  echo "Agent started in background (log: /var/log/uc-agent.log)."
fi
