#!/usr/bin/env python3
"""Update Center agent.

Connects outbound to the hub over WebSocket, reports system info/metrics/updates,
runs upgrade/autoremove/reboot/shutdown/command/self-update jobs, handles live RPCs
(systemd/OpenRC services, Docker containers, processes, package holds), and provides
a root web terminal (pty).
Python 3.7+, standard library only. Runs as root.

Usage:
  uc-agent enroll --hub https://hub.example.com --token TOKEN
  uc-agent run
  uc-agent update [--force]
  uc-agent status
  uc-agent version
"""
import base64, codecs, fcntl, hashlib, json, os, platform, pty, pwd, queue, re, shutil
import signal, socket, ssl, struct, subprocess, sys, termios, threading, time
import urllib.error, urllib.parse, urllib.request

VERSION = "0.2.1"
CONFIG = os.environ.get("UC_CONFIG", "/etc/update-center/agent.json")
METRICS_EVERY = 10
EXEC_TIMEOUT = 3600
UPGRADE_TIMEOUT = int(os.environ.get("UC_UPGRADE_TIMEOUT", "3600"))
# Set by the Docker launcher: run upgrades as transient systemd units on the host so an
# upgrade that restarts Docker itself cannot kill apt/dpkg halfway through.
DETACH_JOBS = os.environ.get("UC_DETACH_JOBS") == "1"

SAFE_PKG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9.+_:~-]{0,127}$")
SAFE_UNIT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,127}$")
SAFE_CONTAINER_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")


def log(*a):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), *a, flush=True)


def agent_sha(path=None):
    try:
        with open(path or os.path.abspath(__file__), "rb") as f:
            return hashlib.sha256(f.read()).hexdigest()[:12]
    except OSError:
        return ""


def valid_pkgs(pkgs):
    out = []
    for p in pkgs or []:
        s = str(p).strip()
        if not s:
            continue
        if not SAFE_PKG_RE.match(s):
            raise ValueError("invalid package name: %r" % s)
        out.append(s)
    return out


def check_unit(unit):
    u = str(unit or "").strip()
    if not SAFE_UNIT_RE.match(u):
        raise ValueError("invalid service unit name")
    return u if "." in u else (u + ".service")


def check_container(name):
    c = str(name or "").strip()
    if not SAFE_CONTAINER_RE.match(c):
        raise ValueError("invalid container name or ID")
    return c


# --------------------------------------------------------------------------- WebSocket client
class WebSocket:
    """Minimal RFC 6455 client: text frames, ping/pong, fragmentation."""
    GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

    def __init__(self, url, headers):
        u = urllib.parse.urlsplit(url)
        port = u.port or (443 if u.scheme == "wss" else 80)
        sock = socket.create_connection((u.hostname, port), timeout=30)
        try:
            if u.scheme == "wss":
                sock = ssl.create_default_context().wrap_socket(sock, server_hostname=u.hostname)
            key = base64.b64encode(os.urandom(16)).decode()
            h = ("[%s]" % u.hostname) if ":" in u.hostname else u.hostname
            host = h + ("" if u.port is None else ":%d" % u.port)
            path = (u.path or "/") + (("?" + u.query) if u.query else "")
            lines = ["GET %s HTTP/1.1" % path, "Host: " + host, "Upgrade: websocket",
                     "Connection: Upgrade", "Sec-WebSocket-Key: " + key, "Sec-WebSocket-Version: 13"]
            lines += ["%s: %s" % kv for kv in headers.items()]
            sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode())
            buf = b""
            while b"\r\n\r\n" not in buf:
                chunk = sock.recv(4096)
                if not chunk or len(buf) > 65536:
                    raise ConnectionError("handshake failed")
                buf += chunk
            head, self.buf = buf.split(b"\r\n\r\n", 1)
            head_lines = head.decode(errors="replace").split("\r\n")
            status = head_lines[0]
            if " 101 " not in status + " ":
                raise PermissionError(status) if " 401 " in status + " " else ConnectionError(status)
            resp_headers = {}
            for line in head_lines[1:]:
                if ":" in line:
                    k, v = line.split(":", 1)
                    resp_headers[k.strip().lower()] = v.strip()
            expected = base64.b64encode(hashlib.sha1((key + self.GUID).encode()).digest()).decode()
            if resp_headers.get("sec-websocket-accept") != expected:
                raise ConnectionError("bad Sec-WebSocket-Accept")
            sock.settimeout(120)  # hub pings every 30s; silence means a dead link
            self.sock = sock
            self.lock = threading.Lock()
        except Exception:
            try:
                sock.close()
            except OSError:
                pass
            raise

    def _read(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise ConnectionError("connection closed")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def _send_frame(self, opcode, payload):
        n = len(payload)
        if n < 126:
            head = struct.pack("!BB", 0x80 | opcode, 0x80 | n)
        elif n < 65536:
            head = struct.pack("!BBH", 0x80 | opcode, 0x80 | 126, n)
        else:
            head = struct.pack("!BBQ", 0x80 | opcode, 0x80 | 127, n)
        mask = os.urandom(4)
        if n:
            m = (mask * (n // 4 + 1))[:n]
            payload = (int.from_bytes(payload, "big") ^ int.from_bytes(m, "big")).to_bytes(n, "big")
        with self.lock:
            self.sock.sendall(head + mask + payload)

    def send(self, obj):
        self._send_frame(1, json.dumps(obj).encode())

    def recv(self):
        """Returns the next text message as str. Raises ConnectionError on close."""
        parts = []
        while True:
            b1, b2 = self._read(2)
            n = b2 & 0x7F
            if n == 126:
                n = struct.unpack("!H", self._read(2))[0]
            elif n == 127:
                n = struct.unpack("!Q", self._read(8))[0]
            mask = self._read(4) if b2 & 0x80 else None
            payload = self._read(n)
            if mask:
                payload = bytes(c ^ mask[i % 4] for i, c in enumerate(payload))
            op = b1 & 0x0F
            if op == 9:
                self._send_frame(10, payload)
            elif op == 8:
                code = struct.unpack("!H", payload[:2])[0] if len(payload) >= 2 else 1005
                raise ConnectionError("closed by hub (%d %s)" % (code, payload[2:].decode(errors="replace")))
            elif op in (0, 1, 2):
                parts.append(payload)
                if b1 & 0x80:
                    return b"".join(parts).decode("utf-8", errors="replace")

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


class Link:
    """The current hub connection (None while disconnected). Sends are dropped when offline."""
    ws = None

    def send(self, obj):
        ws = self.ws
        if ws is None:
            return False
        try:
            ws.send(obj)
            return True
        except (OSError, ConnectionError):
            return False


LINK = Link()


# --------------------------------------------------------------------------- helpers
def sh(cmd, timeout=120, merge_stderr=False):
    """Run a command, return (exit_code, output). Never raises for missing binaries."""
    try:
        p = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT if merge_stderr else subprocess.DEVNULL,
            stdin=subprocess.DEVNULL,
            timeout=timeout,
            env=dict(os.environ, LC_ALL="C", DEBIAN_FRONTEND="noninteractive"),
        )
        return p.returncode, p.stdout.decode(errors="replace")
    except subprocess.TimeoutExpired:
        return 124, "command timed out"
    except OSError as e:
        return 127, str(e) if merge_stderr else ""


def read(path, default=""):
    try:
        with open(path) as f:
            return f.read()
    except OSError:
        return default


def stream(cmd, job_id, timeout=None, detach=False, label=None):
    """Run cmd, streaming merged stdout/stderr to the hub as job_output. Returns exit code.
    detach: in Docker mode, run it outside the agent's cgroup via systemd-run."""
    LINK.send({"type": "job_output", "job_id": job_id, "data": "$ %s\n" % (label or " ".join(cmd))})
    env = dict(os.environ, DEBIAN_FRONTEND="noninteractive")
    if detach and DETACH_JOBS and shutil.which("systemd-run"):
        cmd = ["systemd-run", "--quiet", "--pipe", "--wait", "--collect",
               "--setenv=DEBIAN_FRONTEND=noninteractive", "--"] + cmd
    try:
        p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                             env=env, start_new_session=True)
    except OSError as e:
        LINK.send({"type": "job_output", "job_id": job_id, "data": "error: %s\n" % e})
        return 127
    timed_out = [False]
    timer = None
    if timeout:
        def _on_timeout():
            timed_out[0] = True
            kill_group(p.pid)
        timer = threading.Timer(timeout, _on_timeout)
        timer.start()
    dec = codecs.getincrementaldecoder("utf-8")(errors="replace")
    while True:
        chunk = p.stdout.read1(16384) if hasattr(p.stdout, "read1") else os.read(p.stdout.fileno(), 16384)
        if not chunk:
            break
        LINK.send({"type": "job_output", "job_id": job_id, "data": dec.decode(chunk)})
    tail = dec.decode(b"", final=True)
    if tail:
        LINK.send({"type": "job_output", "job_id": job_id, "data": tail})
    code = p.wait()
    if timer:
        timer.cancel()
    if timed_out[0]:
        LINK.send({"type": "job_output", "job_id": job_id, "data": "\n[command timed out after %ds]\n" % timeout})
    return code


def kill_group(pid):
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        pass


def kernel_reboot_needed():
    """Generic check: running kernel's modules are gone => a newer kernel was installed."""
    rel = platform.release()
    return not (os.path.isdir("/lib/modules/" + rel) or os.path.isdir("/usr/lib/modules/" + rel))


def has_systemd():
    return os.path.isdir("/run/systemd/system") and bool(shutil.which("systemctl"))


# --------------------------------------------------------------------------- package managers
class BasePM:
    name = ""

    def list_held(self):
        return []

    def hold(self, pkg):
        raise RuntimeError("package hold is not supported on %s (use Excluded packages in Policy)" % self.name)

    def unhold(self, pkg):
        raise RuntimeError("package unhold is not supported on %s" % self.name)

    def clean_cmds(self):
        return []


class Apt(BasePM):
    name = "apt"
    UPGRADE_OPTS = ["-y", "-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold"]

    def refresh_cmd(self):
        return ["apt-get", "-q", "update"]

    def list_updates(self):
        _, out = sh(["apt-get", "-s", "-o", "Debug::NoLocking=1", "--with-new-pkgs", "upgrade"])
        ups = []
        for m in re.finditer(r"^Inst (\S+) (?:\[(\S+)\] )?\((\S+) (.*?)\)", out, re.M):
            ups.append({"name": m.group(1), "current": m.group(2), "version": m.group(3),
                        "security": "security" in m.group(4).lower()})
        return ups

    def upgrade_cmds(self, security_only=False, packages=None, autoremove=True, exclude=None):
        pkgs = valid_pkgs(packages)
        if pkgs:
            return [["apt-get"] + self.UPGRADE_OPTS + ["install", "--only-upgrade", "--"] + pkgs]
        if security_only:
            if not shutil.which("unattended-upgrade"):
                raise RuntimeError("security-only upgrades need the 'unattended-upgrades' package")
            cmds = [["unattended-upgrade", "-v"]]
        else:
            cmds = [["apt-get"] + self.UPGRADE_OPTS + ["--with-new-pkgs", "upgrade"]]
        if autoremove and not security_only:
            cmds.append(["apt-get", "-y", "autoremove"])
        return cmds

    def clean_cmds(self):
        return [["apt-get", "-y", "autoremove"], ["apt-get", "-y", "clean"]]

    def list_held(self):
        if not shutil.which("apt-mark"):
            return []
        _, out = sh(["apt-mark", "showhold"])
        return [l.strip() for l in out.splitlines() if l.strip()]

    def hold(self, pkg):
        code, out = sh(["apt-mark", "hold", "--", pkg], merge_stderr=True)
        if code != 0:
            raise RuntimeError(out.strip() or "apt-mark hold failed")

    def unhold(self, pkg):
        code, out = sh(["apt-mark", "unhold", "--", pkg], merge_stderr=True)
        if code != 0:
            raise RuntimeError(out.strip() or "apt-mark unhold failed")

    def reboot_required(self):
        return os.path.exists("/var/run/reboot-required") or os.path.exists("/run/reboot-required")


class Dnf(BasePM):
    def __init__(self, binary):
        self.name = binary

    def refresh_cmd(self):
        return [self.name, "-q", "makecache"]

    def list_updates(self):
        _, out = sh([self.name, "-q", "check-update"], timeout=600)
        _, sec = sh([self.name, "-q", "updateinfo", "list", "--security"], timeout=600)
        sec_names = {l.split()[-1].rsplit("-", 2)[0] for l in sec.splitlines() if l.strip()}
        ups = []
        for line in out.splitlines():
            if line.startswith("Obsoleting"):
                break
            f = line.split()
            if len(f) == 3 and "." in f[0]:
                name = f[0].rsplit(".", 1)[0]
                ups.append({"name": name, "version": f[1], "security": name in sec_names})
        return ups

    def upgrade_cmds(self, security_only=False, packages=None, autoremove=True, exclude=None):
        pkgs = valid_pkgs(packages)
        excl = ["--exclude=" + x for x in valid_pkgs(exclude)]
        if pkgs:
            return [[self.name, "-y", "upgrade"] + excl + ["--"] + pkgs]
        cmds = [[self.name, "-y", "upgrade"] + (["--security"] if security_only else []) + excl]
        if autoremove and not security_only:
            cmds.append([self.name, "-y", "autoremove"])
        return cmds

    def clean_cmds(self):
        return [[self.name, "-y", "autoremove"], [self.name, "clean", "all"]]

    def reboot_required(self):
        if shutil.which("needs-restarting"):
            return sh(["needs-restarting", "-r"])[0] == 1
        return kernel_reboot_needed()


class Pacman(BasePM):
    name = "pacman"

    def refresh_cmd(self):
        return None  # checkupdates uses its own temporary database

    def list_updates(self):
        if shutil.which("checkupdates"):
            _, out = sh(["checkupdates"], timeout=600)
        else:
            sh(["pacman", "-Sy"], timeout=600)
            _, out = sh(["pacman", "-Qu"])
        ups = []
        for line in out.splitlines():
            f = line.split()
            if len(f) >= 4 and f[2] == "->":
                ups.append({"name": f[0], "current": f[1], "version": f[3], "security": False})
        return ups

    def upgrade_cmds(self, security_only=False, packages=None, autoremove=True, exclude=None):
        pkgs = valid_pkgs(packages)
        excl = valid_pkgs(exclude)
        ignore = ["--ignore", ",".join(excl)] if excl else []
        if pkgs:
            return [["pacman", "-S", "--noconfirm"] + ignore + ["--"] + pkgs]
        return [["pacman", "-Syu", "--noconfirm"] + ignore]

    def clean_cmds(self):
        return [["pacman", "-Sc", "--noconfirm"]]

    def reboot_required(self):
        return kernel_reboot_needed()


class Zypper(BasePM):
    name = "zypper"

    def refresh_cmd(self):
        return ["zypper", "-n", "refresh"]

    def list_updates(self):
        _, out = sh(["zypper", "-n", "-q", "list-updates"], timeout=600)
        ups = []
        for line in out.splitlines():
            f = [c.strip() for c in line.split("|")]
            if len(f) >= 5 and f[0] == "v":
                ups.append({"name": f[2], "current": f[3], "version": f[4], "security": False})
        return ups

    def upgrade_cmds(self, security_only=False, packages=None, autoremove=True, exclude=None):
        pkgs = valid_pkgs(packages)
        if pkgs:
            return [["zypper", "-n", "update", "--"] + pkgs]
        if security_only:
            return [["zypper", "-n", "patch", "--category", "security"]]
        return [["zypper", "-n", "update"]]

    def clean_cmds(self):
        return [["zypper", "-n", "clean"]]

    def list_held(self):
        _, out = sh(["zypper", "-n", "-q", "locks"])
        held = []
        for line in out.splitlines():
            f = [c.strip() for c in line.split("|")]
            if len(f) >= 2 and f[0].isdigit() and f[1]:
                held.append(f[1])
        return held

    def hold(self, pkg):
        code, out = sh(["zypper", "-n", "addlock", "--", pkg], merge_stderr=True)
        if code != 0:
            raise RuntimeError(out.strip() or "zypper addlock failed")

    def unhold(self, pkg):
        code, out = sh(["zypper", "-n", "removelock", "--", pkg], merge_stderr=True)
        if code != 0:
            raise RuntimeError(out.strip() or "zypper removelock failed")

    def reboot_required(self):
        return sh(["zypper", "needs-rebooting"])[0] == 102


class Apk(BasePM):
    name = "apk"

    def refresh_cmd(self):
        return ["apk", "update"]

    def list_updates(self):
        _, out = sh(["apk", "version", "-l", "<"])
        ups = []
        for line in out.splitlines()[1:]:
            f = line.split()
            if len(f) == 3 and f[1] == "<":
                ups.append({"name": f[0].rsplit("-", 2)[0], "current": f[0], "version": f[2], "security": False})
        return ups

    def upgrade_cmds(self, security_only=False, packages=None, autoremove=True, exclude=None):
        pkgs = valid_pkgs(packages)
        if pkgs:
            return [["apk", "add", "-u", "--"] + pkgs]
        return [["apk", "upgrade"]]

    def clean_cmds(self):
        return [["apk", "cache", "clean"]] if os.path.isdir("/etc/apk/cache") else []

    def reboot_required(self):
        return kernel_reboot_needed()


def detect_pm():
    for binary, factory in (("apt-get", Apt), ("dnf", lambda: Dnf("dnf")), ("yum", lambda: Dnf("yum")),
                            ("pacman", Pacman), ("zypper", Zypper), ("apk", Apk)):
        if shutil.which(binary):
            return factory()
    return None


PM = detect_pm()


# --------------------------------------------------------------------------- system info & metrics
def os_release():
    d = {}
    for line in read("/etc/os-release").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        d[k.strip()] = v.strip().strip("\"'")
    return d


def os_pretty_name(rel=None):
    rel = os_release() if rel is None else rel
    if rel.get("PRETTY_NAME"):
        return rel["PRETTY_NAME"]
    if rel.get("NAME"):
        return ("%s %s" % (rel["NAME"], rel["VERSION_ID"])).strip() if rel.get("VERSION_ID") else rel["NAME"]
    return platform.system()


def system_info():
    cpuinfo = read("/proc/cpuinfo")
    m = re.search(r"^(?:model name|Model|Hardware)\s*:\s*(.+)$", cpuinfo, re.M)
    mem = re.search(r"MemTotal:\s+(\d+)", read("/proc/meminfo"))
    return {
        "hostname": socket.gethostname(),
        "os": os_pretty_name(),
        "kernel": platform.release(),
        "arch": platform.machine(),
        "cpu": m.group(1).strip() if m else "",
        "cpus": os.cpu_count(),
        "mem_total": int(mem.group(1)) * 1024 if mem else 0,
        "pkg_manager": PM.name if PM else None,
        "virt": sh(["systemd-detect-virt"])[1].strip() or None,
        "ips": sh(["hostname", "-I"])[1].split()[:6],
        "python": platform.python_version(),
        "init": "systemd" if has_systemd() else ("openrc" if shutil.which("rc-status") else "other"),
    }


class Metrics:
    REAL_FS = {"ext2", "ext3", "ext4", "xfs", "btrfs", "zfs", "vfat", "f2fs", "reiserfs", "jfs", "ntfs", "exfat"}

    def __init__(self):
        self.prev_cpu = None
        self.prev_net = None

    def cpu(self):
        line = read("/proc/stat").split("\n", 1)[0].split()
        if len(line) < 5:
            return None
        f = [int(x) for x in line[1:]]
        idle, total = f[3] + (f[4] if len(f) > 4 else 0), sum(f)
        pct = None
        if self.prev_cpu and total > self.prev_cpu[1]:
            pct = round(100 * (1 - (idle - self.prev_cpu[0]) / (total - self.prev_cpu[1])), 1)
        self.prev_cpu = (idle, total)
        return pct

    def net(self):
        rx = tx = 0
        for line in read("/proc/net/dev").splitlines()[2:]:
            if ":" not in line:
                continue
            name, data = line.split(":", 1)
            if name.strip() == "lo":
                continue
            f = data.split()
            if len(f) >= 9:
                rx, tx = rx + int(f[0]), tx + int(f[8])
        t = time.monotonic()
        rate = None
        if self.prev_net:
            dt = t - self.prev_net[0]
            if dt > 0:
                rate = {"rx": max(0, int((rx - self.prev_net[1]) / dt)),
                        "tx": max(0, int((tx - self.prev_net[2]) / dt))}
        self.prev_net = (t, rx, tx)
        return rate

    @classmethod
    def disks(cls):
        out, seen = [], set()
        for line in read("/proc/mounts").splitlines():
            f = line.split()
            if len(f) < 3 or f[2] not in cls.REAL_FS or f[0] in seen:
                continue
            seen.add(f[0])
            mount = f[1].replace("\\040", " ")
            try:
                s = os.statvfs(mount)
            except OSError:
                continue
            total = s.f_blocks * s.f_frsize
            if not total:
                continue
            used = total - s.f_bfree * s.f_frsize
            avail = s.f_bavail * s.f_frsize
            out.append({"mount": mount, "fs": f[2], "total": total, "used": used,
                        "pct": round(100 * used / (used + avail)) if used + avail else 0})
        return out

    @staticmethod
    def top():
        code, out = sh(["ps", "-eo", "pid,pcpu,pmem,comm", "--sort=-pcpu", "--no-headers"])
        procs = []
        for line in out.splitlines()[:6]:
            f = line.split(None, 3)
            if len(f) == 4:
                try:
                    procs.append({"pid": int(f[0]), "cpu": float(f[1]), "mem": float(f[2]), "cmd": f[3]})
                except ValueError:
                    continue
        return procs

    def collect(self):
        mi = {k: int(v.split()[0]) * 1024 for k, v in
              (l.split(":", 1) for l in read("/proc/meminfo").splitlines() if ":" in l)}
        total = mi.get("MemTotal", 0)
        avail = mi.get("MemAvailable", mi.get("MemFree", 0))
        swap_t = mi.get("SwapTotal", 0)
        temp = read("/sys/class/thermal/thermal_zone0/temp").strip()
        return {
            "cpu_pct": self.cpu(),
            "mem_total": total, "mem_used": total - avail,
            "mem_pct": round(100 * (total - avail) / total, 1) if total else None,
            "swap_pct": round(100 * (swap_t - mi.get("SwapFree", 0)) / swap_t, 1) if swap_t else 0,
            "load": list(os.getloadavg()),
            "uptime": int(float(read("/proc/uptime", "0 0").split()[0])),
            "temp": round(int(temp) / 1000, 1) if temp.lstrip("-").isdigit() else None,
            "net": self.net(),
            "disks": self.disks(),
            "top": self.top(),
            "procs": len([p for p in os.listdir("/proc") if p.isdigit()]),
        }


def metrics_loop():
    m = Metrics()
    while True:
        try:
            data = m.collect()
            LINK.send({"type": "metrics", "metrics": data})
        except Exception as e:  # never let metrics kill the agent
            log("metrics error:", e)
        time.sleep(METRICS_EVERY)


def inventory():
    inv = {"pkg_manager": PM.name if PM else None, "updates": [], "held": [], "reboot_required": False,
           "docker_available": bool(shutil.which("docker"))}
    if PM:
        inv["updates"] = PM.list_updates()
        inv["held"] = PM.list_held()
        inv["reboot_required"] = PM.reboot_required()
        if inv["reboot_required"]:
            pkgs = read("/var/run/reboot-required.pkgs") or read("/run/reboot-required.pkgs")
            inv["reboot_pkgs"] = pkgs.split()
    if has_systemd():
        inv["failed_units"] = [l.split()[0] for l in sh(["systemctl", "--failed", "--no-legend", "--plain"])[1].splitlines() if l.strip()]
    if shutil.which("docker"):
        code, out = sh(["docker", "ps", "-a", "--format", "{{json .}}"], timeout=20)
        if code == 0:
            cs = []
            for l in out.splitlines():
                if not l.strip():
                    continue
                try:
                    cs.append(json.loads(l))
                except ValueError:
                    continue
            inv["containers"] = [{"id": c.get("ID"), "name": c.get("Names"), "image": c.get("Image"),
                                  "state": c.get("State"), "status": c.get("Status"), "ports": c.get("Ports")} for c in cs]
    return inv


# --------------------------------------------------------------------------- jobs
PKG_QUEUE = queue.Queue()  # package-manager work is serialized (apt/dnf locks)


def pkg_worker():
    while True:
        task = PKG_QUEUE.get()
        try:
            if task["type"] == "refresh":
                if PM and PM.refresh_cmd():
                    sh(PM.refresh_cmd(), timeout=900)
                LINK.send({"type": "inventory", "inventory": inventory()})
            elif task["type"] == "upgrade":
                job_upgrade(task["job_id"], task["params"])
            elif task["type"] == "autoremove":
                job_autoremove(task["job_id"])
        except Exception as e:
            log("pkg task failed:", e)
            if task.get("job_id"):
                LINK.send({"type": "job_output", "job_id": task["job_id"], "data": "\nagent error: %s\n" % e})
                LINK.send({"type": "job_done", "job_id": task["job_id"], "exit_code": 1})


def job_upgrade(job_id, params):
    if not PM:
        raise RuntimeError("no supported package manager found")
    security_only = bool(params.get("security_only"))
    packages = valid_pkgs(params.get("packages"))
    autoremove = bool(params.get("autoremove", True))
    exclude = valid_pkgs(params.get("exclude"))
    pre_cmd = str(params.get("pre_cmd") or "").strip()
    post_cmd = str(params.get("post_cmd") or "").strip()

    if pre_cmd:
        LINK.send({"type": "job_output", "job_id": job_id, "data": "== running pre-update hook ==\n"})
        code = stream(["/bin/sh", "-c", pre_cmd], job_id, timeout=EXEC_TIMEOUT, label=pre_cmd)
        if code != 0:
            LINK.send({"type": "job_output", "job_id": job_id, "data": "\n[pre-update hook failed with exit %d — aborting upgrade]\n" % code})
            LINK.send({"type": "job_done", "job_id": job_id, "exit_code": code, "result": {"upgraded": 0, "reboot_required": PM.reboot_required()}})
            return

    cmds = PM.upgrade_cmds(security_only=security_only, packages=packages, autoremove=autoremove, exclude=exclude)
    code = 0
    if PM.refresh_cmd():
        code = stream(PM.refresh_cmd(), job_id, timeout=900, detach=True)

    temp_held = []
    try:
        if code == 0 and exclude and PM.name in ("apt", "zypper") and not packages:
            already = set(PM.list_held())
            for pkg in exclude:
                if pkg not in already:
                    try:
                        PM.hold(pkg)
                        temp_held.append(pkg)
                    except Exception as e:
                        LINK.send({"type": "job_output", "job_id": job_id, "data": "note: could not hold %s (%s)\n" % (pkg, e)})
        before = {u["name"] for u in PM.list_updates()} if code == 0 else set()
        for cmd in cmds:
            if code != 0:
                break
            code = stream(cmd, job_id, timeout=UPGRADE_TIMEOUT, detach=True)
    finally:
        for pkg in temp_held:
            try:
                PM.unhold(pkg)
            except Exception:
                pass

    if code == 0 and post_cmd:
        LINK.send({"type": "job_output", "job_id": job_id, "data": "\n== running post-update hook ==\n"})
        code = stream(["/bin/sh", "-c", post_cmd], job_id, timeout=EXEC_TIMEOUT, label=post_cmd)

    inv = inventory()
    after = {u["name"] for u in inv.get("updates", [])}
    upgraded = len(before - after) if code == 0 else 0
    reboot = inv["reboot_required"]
    LINK.send({"type": "job_output", "job_id": job_id,
               "data": "\n== finished with exit code %d, reboot required: %s ==\n" % (code, "yes" if reboot else "no")})
    LINK.send({"type": "job_done", "job_id": job_id, "exit_code": code,
               "result": {"upgraded": upgraded, "reboot_required": reboot}})
    LINK.send({"type": "inventory", "inventory": inv})


def job_autoremove(job_id):
    if not PM:
        raise RuntimeError("no supported package manager found")
    cmds = PM.clean_cmds()
    code = 0
    if not cmds:
        LINK.send({"type": "job_output", "job_id": job_id, "data": "Nothing to clean on %s.\n" % PM.name})
    for cmd in cmds:
        if code != 0:
            break
        code = stream(cmd, job_id, timeout=UPGRADE_TIMEOUT, detach=True)
    LINK.send({"type": "job_done", "job_id": job_id, "exit_code": code})
    LINK.send({"type": "inventory", "inventory": inventory()})


def job_exec(job_id, command):
    code = stream(["/bin/sh", "-c", command], job_id, timeout=EXEC_TIMEOUT, label=command)
    LINK.send({"type": "job_done", "job_id": job_id, "exit_code": code})


def reboot_cmd():
    if has_systemd():
        return ["systemctl", "reboot"]
    for cand in (["reboot"], ["/sbin/reboot"], ["shutdown", "-r", "now"], ["/sbin/shutdown", "-r", "now"]):
        if shutil.which(cand[0]) or os.path.exists(cand[0]):
            return cand
    return ["reboot"]


def poweroff_cmd():
    if has_systemd():
        return ["systemctl", "poweroff"]
    for cand in (["poweroff"], ["/sbin/poweroff"], ["shutdown", "-h", "now"], ["/sbin/shutdown", "-h", "now"]):
        if shutil.which(cand[0]) or os.path.exists(cand[0]):
            return cand
    return ["poweroff"]


def job_reboot(job_id):
    cmd = reboot_cmd()
    LINK.send({"type": "job_output", "job_id": job_id, "data": "Rebooting now (%s)…\n" % " ".join(cmd)})
    time.sleep(1)
    code = stream(cmd, job_id, timeout=60)
    LINK.send({"type": "job_done", "job_id": job_id, "exit_code": code})


def job_shutdown(job_id):
    cmd = poweroff_cmd()
    LINK.send({"type": "job_output", "job_id": job_id, "data": "Powering off now (%s)…\n" % " ".join(cmd)})
    time.sleep(1)
    code = stream(cmd, job_id, timeout=60)
    LINK.send({"type": "job_done", "job_id": job_id, "exit_code": code})


def download_and_stage_agent(hub_url):
    """Downloads /agent/uc-agent.py from hub, syntax-checks it, and atomically replaces __file__.
    Returns (changed: bool, new_version: str, new_sha: str)."""
    url = hub_url.rstrip("/") + "/agent/uc-agent.py"
    target = os.path.abspath(__file__)
    cur_sha = agent_sha(target)
    tmp = target + ".new"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "uc-agent/" + VERSION})
        with urllib.request.urlopen(req, timeout=30) as r:
            data = r.read()
        if b"def main():" not in data:
            raise RuntimeError("downloaded file does not look like uc-agent.py")
        new_sha = hashlib.sha256(data).hexdigest()[:12]
        m = re.search(r'^VERSION\s*=\s*"([^"]+)"', data.decode(errors="replace"), re.M)
        new_ver = m.group(1) if m else "unknown"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o700)
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        code, out = sh([sys.executable, "-m", "py_compile", tmp], timeout=30, merge_stderr=True)
        if code != 0:
            raise RuntimeError("syntax check failed: %s" % out)
        os.replace(tmp, target)
        shutil.rmtree(os.path.join(os.path.dirname(target), "__pycache__"), ignore_errors=True)
        return (new_sha != cur_sha), new_ver, new_sha
    except Exception:
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except OSError:
            pass
        raise


def job_agent_update(job_id):
    cfg = load_config()
    url = cfg["hub"].rstrip("/") + "/agent/uc-agent.py"
    cur_sha = agent_sha()
    LINK.send({"type": "job_output", "job_id": job_id, "data": "Downloading %s (current v%s %s)…\n" % (url, VERSION, cur_sha)})
    try:
        changed, new_ver, new_sha = download_and_stage_agent(cfg["hub"])
        msg = "Updated agent (%s/%s -> %s/%s). Restarting…\n" % (VERSION, cur_sha, new_ver, new_sha) if changed \
            else "Re-synced agent (v%s %s). Restarting…\n" % (new_ver, new_sha)
        LINK.send({"type": "job_output", "job_id": job_id, "data": msg})
        LINK.send({"type": "job_done", "job_id": job_id, "exit_code": 0, "result": {"version": new_ver, "sha": new_sha}})
        time.sleep(0.5)
        ws = LINK.ws
        if ws is not None:
            ws.close()
        os.execv(sys.executable, [sys.executable] + sys.argv)
    except Exception as e:
        LINK.send({"type": "job_output", "job_id": job_id, "data": "Self-update failed: %s\n" % e})
        LINK.send({"type": "job_done", "job_id": job_id, "exit_code": 1})


def bg(fn, *args):
    threading.Thread(target=fn, args=args, daemon=True).start()


# --------------------------------------------------------------------------- RPC (services / docker / procs / holds)
def rpc_services_list(_params):
    if has_systemd():
        _, u_out = sh(["systemctl", "list-units", "--type=service", "--all", "--no-legend", "--no-pager", "--plain"])
        _, f_out = sh(["systemctl", "list-unit-files", "--type=service", "--no-legend", "--no-pager", "--plain"])
        enabled_map = {}
        for line in f_out.splitlines():
            p = line.split()
            if len(p) >= 2:
                enabled_map[p[0]] = p[1]
        services = []
        seen = set()
        for line in u_out.splitlines():
            p = line.split(None, 4)
            if len(p) >= 4 and p[0].endswith(".service"):
                seen.add(p[0])
                services.append({
                    "unit": p[0], "load": p[1], "active": p[2], "sub": p[3],
                    "description": p[4].strip() if len(p) > 4 else "",
                    "enabled": enabled_map.get(p[0], ""),
                })
        return {"manager": "systemd", "services": services}
    if shutil.which("rc-status"):
        _, out = sh(["rc-status", "-a", "-C"])
        services = []
        runlevel = ""
        for line in out.splitlines():
            if line.startswith("Runlevel:"):
                runlevel = line.split(":", 1)[1].strip()
            elif "[" in line and "]" in line:
                name = line.split("[", 1)[0].strip()
                state = line.split("[", 1)[1].split("]", 1)[0].strip()
                if name:
                    services.append({
                        "unit": name, "load": "loaded",
                        "active": "active" if "started" in state else ("failed" if "crashed" in state else "inactive"),
                        "sub": state, "description": "runlevel: " + runlevel, "enabled": runlevel,
                    })
        return {"manager": "openrc", "services": services}
    return {"manager": None, "services": []}


def rpc_service_action(params):
    action = str(params.get("action") or "")
    if action not in ("start", "stop", "restart", "reload", "enable", "disable"):
        raise ValueError("unsupported service action")
    raw_unit = str(params.get("unit") or "").strip()
    if not SAFE_UNIT_RE.match(raw_unit):
        raise ValueError("invalid service unit")
    if has_systemd():
        unit = check_unit(raw_unit)
        code, out = sh(["systemctl", action, "--", unit], timeout=60, merge_stderr=True)
    elif shutil.which("rc-service"):
        if action in ("enable", "disable"):
            cmd = ["rc-update", "add" if action == "enable" else "del", raw_unit, "default"]
        else:
            cmd = ["rc-service", raw_unit, action]
        code, out = sh(cmd, timeout=60, merge_stderr=True)
    else:
        raise RuntimeError("no supported service manager (systemd / openrc)")
    if code != 0:
        raise RuntimeError(out.strip() or ("exit code %d" % code))
    LINK.send({"type": "inventory", "inventory": inventory()})
    return {"output": out.strip()}


def rpc_service_logs(params):
    raw_unit = str(params.get("unit") or "").strip()
    if not SAFE_UNIT_RE.match(raw_unit):
        raise ValueError("invalid service unit")
    lines = max(10, min(500, int(params.get("lines") or 120)))
    if shutil.which("journalctl") and has_systemd():
        unit = check_unit(raw_unit)
        _, out = sh(["journalctl", "-u", unit, "-n", str(lines), "--no-pager", "-o", "short-iso"], timeout=30, merge_stderr=True)
        return {"logs": out}
    for lf in ("/var/log/syslog", "/var/log/messages"):
        if os.path.exists(lf):
            _, out = sh(["tail", "-n", str(lines * 4), lf], timeout=15)
            base = raw_unit.replace(".service", "")
            matched = [l for l in out.splitlines() if base in l][-lines:]
            return {"logs": "\n".join(matched) or "(no matching log lines in %s)" % lf}
    return {"logs": "(journalctl not available on this system)"}


def rpc_docker_list(_params):
    if not shutil.which("docker"):
        return {"available": False, "containers": []}
    code, out = sh(["docker", "ps", "-a", "--no-trunc", "--format", "{{json .}}"], timeout=25, merge_stderr=True)
    if code != 0:
        raise RuntimeError(out.strip() or "docker ps failed")
    cs = []
    for l in out.splitlines():
        if not l.strip():
            continue
        try:
            c = json.loads(l)
            cs.append({
                "id": (c.get("ID") or "")[:12],
                "name": c.get("Names") or "",
                "image": c.get("Image") or "",
                "state": c.get("State") or "",
                "status": c.get("Status") or "",
                "ports": c.get("Ports") or "",
                "created": c.get("RunningFor") or c.get("CreatedAt") or "",
            })
        except ValueError:
            continue
    return {"available": True, "containers": cs}


def rpc_docker_action(params):
    if not shutil.which("docker"):
        raise RuntimeError("docker is not installed")
    action = str(params.get("action") or "")
    if action == "prune":
        code, out = sh(["docker", "system", "prune", "-f"], timeout=120, merge_stderr=True)
        if code != 0:
            raise RuntimeError(out.strip() or "docker prune failed")
        LINK.send({"type": "inventory", "inventory": inventory()})
        return {"output": out.strip()}
    if action not in ("start", "stop", "restart", "remove", "pull"):
        raise ValueError("unsupported docker action")
    c = check_container(params.get("container"))
    if action == "remove":
        cmd = ["docker", "rm", "-f", "--", c]
    elif action == "pull":
        ic, img = sh(["docker", "inspect", "--format", "{{.Config.Image}}", "--", c], timeout=20, merge_stderr=True)
        if ic != 0 or not img.strip():
            raise RuntimeError(img.strip() or "cannot inspect container image")
        cmd = ["docker", "pull", "--", img.strip()]
    else:
        cmd = ["docker", action, "--", c]
    code, out = sh(cmd, timeout=180, merge_stderr=True)
    if code != 0:
        raise RuntimeError(out.strip() or ("docker %s failed" % action))
    LINK.send({"type": "inventory", "inventory": inventory()})
    return {"output": out.strip()}


def rpc_docker_logs(params):
    if not shutil.which("docker"):
        raise RuntimeError("docker is not installed")
    c = check_container(params.get("container"))
    lines = max(10, min(500, int(params.get("lines") or 120)))
    _, out = sh(["docker", "logs", "--tail", str(lines), "--timestamps", "--", c], timeout=30, merge_stderr=True)
    return {"logs": out}


def rpc_procs_list(params):
    sort_by = "-pmem" if params.get("sort") == "mem" else "-pcpu"
    limit = max(10, min(200, int(params.get("limit") or 60)))
    code, out = sh(["ps", "-eo", "pid,user,pcpu,pmem,rss,etime,args", "--sort=" + sort_by, "--no-headers"])
    procs = []
    if code == 0 and out.strip():
        for line in out.splitlines()[:limit]:
            f = line.split(None, 6)
            if len(f) >= 7:
                try:
                    procs.append({
                        "pid": int(f[0]), "user": f[1], "cpu": float(f[2]), "mem": float(f[3]),
                        "rss": int(f[4]) * 1024, "time": f[5], "cmd": f[6],
                    })
                except ValueError:
                    continue
        return {"processes": procs}
    # BusyBox / Alpine fallback
    _, out = sh(["ps", "-o", "pid,user,vsz,comm,args"])
    for line in out.splitlines()[1:limit + 1]:
        f = line.split(None, 4)
        if len(f) >= 4:
            try:
                vsz = int(f[2].rstrip("mkgMKG")) * 1024 if f[2].isdigit() else 0
                procs.append({"pid": int(f[0]), "user": f[1], "cpu": 0.0, "mem": 0.0,
                              "rss": vsz, "time": "-", "cmd": f[4] if len(f) > 4 else f[3]})
            except ValueError:
                continue
    return {"processes": procs}


def rpc_proc_kill(params):
    pid = int(params.get("pid") or 0)
    if pid <= 1 or pid == os.getpid():
        raise ValueError("refusing to signal PID %d" % pid)
    sig_name = str(params.get("signal") or "TERM").upper()
    sig_map = {"TERM": signal.SIGTERM, "KILL": signal.SIGKILL, "HUP": signal.SIGHUP, "INT": signal.SIGINT}
    if sig_name not in sig_map:
        raise ValueError("unsupported signal")
    os.kill(pid, sig_map[sig_name])
    return {"ok": True}


def rpc_pkg_hold(params):
    if not PM:
        raise RuntimeError("no supported package manager")
    pkgs = valid_pkgs([params.get("package")])
    if not pkgs:
        raise ValueError("package required")
    if params.get("hold", True):
        PM.hold(pkgs[0])
    else:
        PM.unhold(pkgs[0])
    inv = inventory()
    LINK.send({"type": "inventory", "inventory": inv})
    return {"held": inv.get("held", [])}


RPC_HANDLERS = {
    "services_list": rpc_services_list,
    "service_action": rpc_service_action,
    "service_logs": rpc_service_logs,
    "docker_list": rpc_docker_list,
    "docker_action": rpc_docker_action,
    "docker_logs": rpc_docker_logs,
    "procs_list": rpc_procs_list,
    "proc_kill": rpc_proc_kill,
    "pkg_hold": rpc_pkg_hold,
}


def run_rpc(req_id, action, params):
    fn = RPC_HANDLERS.get(action)
    if not fn:
        LINK.send({"type": "rpc_res", "id": req_id, "ok": False, "error": "unsupported action: %s" % action})
        return
    try:
        data = fn(params)
        LINK.send({"type": "rpc_res", "id": req_id, "ok": True, "data": data})
    except Exception as e:
        LINK.send({"type": "rpc_res", "id": req_id, "ok": False, "error": str(e)})


# --------------------------------------------------------------------------- terminals
TERMINALS = {}  # sid -> (pid, fd)


def term_open(sid, cols, rows):
    if sid in TERMINALS:
        term_close(sid)
    try:
        shell = pwd.getpwuid(os.getuid()).pw_shell or "/bin/sh"
        home = pwd.getpwuid(os.getuid()).pw_dir or "/"
    except KeyError:
        shell, home = "/bin/sh", "/"
    if not os.path.exists(shell):
        shell = "/bin/sh"
    pid, fd = pty.fork()
    if pid == 0:  # child
        try:
            os.chdir(home)
        except OSError:
            pass
        os.environ.update(TERM="xterm-256color", HOME=home, LANG=os.environ.get("LANG", "C.UTF-8"))
        try:
            os.execvp(shell, [shell, "-l"])
        except OSError:
            os._exit(127)
    TERMINALS[sid] = (pid, fd)
    term_resize(sid, cols, rows)
    bg(term_reader, sid, pid, fd)


def term_reader(sid, pid, fd):
    while True:
        try:
            data = os.read(fd, 65536)
        except OSError:
            data = b""
        if not data:
            break
        LINK.send({"type": "term_output", "sid": sid, "data": base64.b64encode(data).decode()})
    term_close(sid)
    try:
        os.waitpid(pid, 0)
    except OSError:
        pass
    LINK.send({"type": "term_exit", "sid": sid})


def term_resize(sid, cols, rows):
    t = TERMINALS.get(sid)
    if t and cols > 0 and rows > 0:
        try:
            fcntl.ioctl(t[1], termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        except OSError:
            pass


def term_close(sid):
    t = TERMINALS.pop(sid, None)
    if t:
        for action in (lambda: os.kill(t[0], signal.SIGHUP), lambda: os.close(t[1])):
            try:
                action()
            except OSError:
                pass


# --------------------------------------------------------------------------- main loop
def handle(m):
    t = m.get("type")
    if t == "refresh":
        PKG_QUEUE.put({"type": "refresh"})
    elif t == "job":
        kind, job_id, params = m.get("kind"), m.get("job_id"), m.get("params") or {}
        if kind == "upgrade":
            PKG_QUEUE.put({"type": "upgrade", "job_id": job_id, "params": params})
        elif kind == "autoremove":
            PKG_QUEUE.put({"type": "autoremove", "job_id": job_id})
        elif kind == "reboot":
            bg(job_reboot, job_id)
        elif kind == "shutdown":
            bg(job_shutdown, job_id)
        elif kind == "exec":
            bg(job_exec, job_id, str(params.get("command", "")))
        elif kind == "agent_update":
            bg(job_agent_update, job_id)
        else:
            LINK.send({"type": "job_done", "job_id": job_id, "exit_code": 2})
    elif t == "rpc":
        bg(run_rpc, m.get("id"), m.get("action"), m.get("params") or {})
    elif t == "term_open":
        term_open(m["sid"], int(m.get("cols", 80)), int(m.get("rows", 24)))
    elif t == "term_input":
        tt = TERMINALS.get(m.get("sid"))
        if tt:
            try:
                os.write(tt[1], m.get("data", "").encode())
            except OSError:
                pass
    elif t == "term_resize":
        term_resize(m.get("sid"), int(m.get("cols", 0)), int(m.get("rows", 0)))
    elif t == "term_close":
        term_close(m.get("sid"))


def load_config():
    with open(CONFIG) as f:
        return json.load(f)


def run():
    cfg = load_config()
    url = re.sub(r"^http", "ws", cfg["hub"].rstrip("/")) + "/ws/agent"
    if url.startswith("ws://"):
        log("WARNING: hub URL is not HTTPS — traffic (incl. terminal) is unencrypted")
    headers = {"Authorization": "Bearer %s:%s" % (cfg["host_id"], cfg["secret"]),
               "User-Agent": "uc-agent/" + VERSION}
    for target in (pkg_worker, metrics_loop):
        bg(target)
    delay = 5
    while True:
        ws = None
        try:
            ws = WebSocket(url, headers)
            log("connected to", cfg["hub"])
            delay = 5
            LINK.ws = ws
            ws.send({"type": "hello", "agent_version": VERSION, "agent_sha": agent_sha(), "info": system_info()})
            PKG_QUEUE.put({"type": "refresh"})
            while True:
                msg = json.loads(ws.recv())
                try:
                    handle(msg)
                except Exception as e:  # a bad message must not drop the connection
                    log("error handling %s: %s" % (msg.get("type"), e))
        except PermissionError as e:
            log("hub rejected credentials (%s) — host removed? retrying in 5 min" % e)
            delay = 300
        except Exception as e:
            log("connection lost:", e)
        finally:
            LINK.ws = None
            if ws is not None:
                ws.close()
        for sid in list(TERMINALS):
            term_close(sid)
        time.sleep(delay)
        delay = min(delay * 2, 60) if delay < 300 else 300


def enroll(hub, token):
    hub = hub.rstrip("/")
    body = json.dumps({"token": token, "hostname": socket.gethostname()}).encode()
    req = urllib.request.Request(hub + "/api/agent/enroll", data=body, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            res = json.load(r)
    except urllib.error.HTTPError as e:
        sys.exit("enrollment failed: %s %s" % (e.code, e.read().decode(errors="replace")))
    os.makedirs(os.path.dirname(os.path.abspath(CONFIG)), mode=0o700, exist_ok=True)
    fd = os.open(CONFIG, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump({"hub": hub, "host_id": res["host_id"], "secret": res["secret"]}, f)
    print("enrolled as '%s' (%s)" % (res["name"], res["host_id"]))


def cli_update(force=False):
    if os.geteuid() != 0:
        sys.exit("error: run as root (sudo uc-agent update)")
    cfg = load_config()
    cur_sha = agent_sha()
    changed, new_ver, new_sha = download_and_stage_agent(cfg["hub"])
    if not changed and not force:
        print("Already up to date: v%s (%s)" % (new_ver, new_sha))
        return
    print("Updated uc-agent: v%s (%s) -> v%s (%s)" % (VERSION, cur_sha, new_ver, new_sha))
    if has_systemd() and sh(["systemctl", "is-active", "--quiet", "uc-agent"])[0] == 0:
        sh(["systemctl", "restart", "uc-agent"])
        print("Restarted systemd service uc-agent.")
    elif shutil.which("rc-service") and sh(["rc-service", "uc-agent", "status"])[0] == 0:
        sh(["rc-service", "uc-agent", "restart"])
        print("Restarted OpenRC service uc-agent.")
    elif shutil.which("docker") and sh(["docker", "ps", "-q", "-f", "name=^uc-agent$"])[1].strip():
        sh(["docker", "restart", "uc-agent"])
        print("Restarted Docker container uc-agent.")
    else:
        print("Agent file updated on disk. Restart your running uc-agent process to apply.")


def cli_status():
    print("uc-agent v%s (%s)" % (VERSION, agent_sha()))
    print("script: %s" % os.path.abspath(__file__))
    if os.path.exists(CONFIG):
        try:
            cfg = load_config()
            print("config: %s (hub: %s, host_id: %s)" % (CONFIG, cfg.get("hub"), cfg.get("host_id")))
        except PermissionError:
            print("config: %s (run with sudo to read details)" % CONFIG)
    else:
        print("config: %s (not enrolled)" % CONFIG)
    if has_systemd():
        _, st = sh(["systemctl", "is-active", "uc-agent"], merge_stderr=True)
        print("systemd service: %s" % (st.strip() or "inactive"))
    elif shutil.which("rc-service"):
        _, st = sh(["rc-service", "uc-agent", "status"], merge_stderr=True)
        print("openrc service: %s" % (st.strip() or "stopped"))


def main():
    args = sys.argv[1:]
    if args[:1] == ["enroll"]:
        opts = dict(zip(args[1::2], args[2::2]))
        if "--hub" not in opts or "--token" not in opts:
            sys.exit(__doc__)
        enroll(opts["--hub"], opts["--token"])
    elif args[:1] == ["run"]:
        if os.geteuid() != 0:
            log("WARNING: not running as root — updates, reboots and terminal will be limited")
        run()
    elif args[:1] == ["update"]:
        cli_update(force="--force" in args[1:])
    elif args[:1] == ["status"]:
        cli_status()
    elif args[:1] in (["version"], ["--version"], ["-v"]):
        print("%s (%s)" % (VERSION, agent_sha()))
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
