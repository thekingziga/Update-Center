#!/bin/sh
# Installs the agent onto the host and runs it inside the host's namespaces.
# Env: UC_HUB (hub URL, needed for first enrollment), UC_TOKEN (one-time enrollment token),
#      UC_FORCE_SYNC=1 (overwrite host uc-agent.py even if host already has equal/newer version).
set -eu
die() { echo "error: $*" >&2; exit 1; }

# With --pid=host, PID 1 is the host's init and lives in a different mount namespace.
[ "$(readlink /proc/1/ns/mnt)" != "$(readlink /proc/self/ns/mnt)" ] \
  || die "run with --pid=host and --privileged (see docs/agent.md)"
H="nsenter --target 1 --mount --uts --ipc --net --pid --"
$H true 2>/dev/null || die "cannot enter host namespaces — is the container --privileged?"
$H sh -c 'command -v python3 >/dev/null' || die "the host needs python3 (apt install python3)"
if $H sh -c 'systemctl is-active --quiet uc-agent 2>/dev/null'; then
  die "the native uc-agent service is already running on this host — use either it or this container, not both"
fi

$H mkdir -p /opt/update-center /usr/local/bin
IMG_VER=$(sed -n 's/^VERSION = "\(.*\)"/\1/p' /uc-agent.py | head -n 1)
HOST_VER=$($H sed -n 's/^VERSION = "\(.*\)"/\1/p' /opt/update-center/uc-agent.py 2>/dev/null | head -n 1 || true)

NEED_COPY=0
if [ "${UC_FORCE_SYNC:-0}" = "1" ] || [ -z "$HOST_VER" ]; then
  NEED_COPY=1
elif $H python3 -c "import sys; p=lambda s: tuple(int(x) for x in s.split('.') if x.isdigit()); sys.exit(0 if p(sys.argv[1]) > p(sys.argv[2]) else 1)" "$IMG_VER" "$HOST_VER" 2>/dev/null; then
  NEED_COPY=1
fi

if [ "$NEED_COPY" = "1" ]; then
  $H sh -c 'cat > /opt/update-center/uc-agent.py.new && chmod 700 /opt/update-center/uc-agent.py.new && mv /opt/update-center/uc-agent.py.new /opt/update-center/uc-agent.py' < /uc-agent.py
fi

$H sh -c 'cat > /usr/local/bin/uc-agent && chmod 755 /usr/local/bin/uc-agent' <<'EOF'
#!/bin/sh
exec python3 /opt/update-center/uc-agent.py "$@"
EOF

if ! $H test -f /etc/update-center/agent.json; then
  [ -n "${UC_HUB:-}" ] && [ -n "${UC_TOKEN:-}" ] || die "first start needs UC_HUB and UC_TOKEN"
  $H python3 /opt/update-center/uc-agent.py enroll --hub "$UC_HUB" --token "$UC_TOKEN"
fi

export UC_DETACH_JOBS=1
exec $H python3 -u /opt/update-center/uc-agent.py run
