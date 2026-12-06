import base64
import hashlib
import importlib.machinery
import importlib.util
import os
import socket
import struct
import sys
import threading
import types
import unittest
from unittest import mock

# Allow importing agent/uc-agent.py on non-Linux dev machines (e.g. Windows) for unit testing.
if sys.platform == "win32":
    for _mod in ("fcntl", "pty", "pwd", "termios"):
        if _mod not in sys.modules:
            sys.modules[_mod] = types.ModuleType(_mod)

AGENT_PATH = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "agent", "uc-agent.py"))
_loader = importlib.machinery.SourceFileLoader("uc_agent", AGENT_PATH)
_spec = importlib.util.spec_from_loader("uc_agent", _loader)
agent = importlib.util.module_from_spec(_spec)
_loader.exec_module(agent)


class TestValidation(unittest.TestCase):
    def test_valid_pkgs_rejects_flags_and_injection(self):
        self.assertEqual(agent.valid_pkgs(["openssl", "libssl3:amd64", "linux-image-6.1+deb12"]),
                         ["openssl", "libssl3:amd64", "linux-image-6.1+deb12"])
        with self.assertRaises(ValueError):
            agent.valid_pkgs(["-oDpkg::Options::=evil"])
        with self.assertRaises(ValueError):
            agent.valid_pkgs(["openssl; rm -rf /"])

    def test_check_unit_and_container(self):
        self.assertEqual(agent.check_unit("nginx"), "nginx.service")
        self.assertEqual(agent.check_unit("ssh@10.0.0.1.service"), "ssh@10.0.0.1.service")
        with self.assertRaises(ValueError):
            agent.check_unit("../evil")
        self.assertEqual(agent.check_container("my_app-1.2"), "my_app-1.2")
        with self.assertRaises(ValueError):
            agent.check_container("--privileged")


class TestOsRelease(unittest.TestCase):
    def test_parses_quotes_and_ignores_comments(self):
        sample = """
# comment
NAME='Ubuntu'
VERSION_ID="24.04"
PRETTY_NAME="Ubuntu 24.04.1 LTS"
"""
        with mock.patch.object(agent, "read", return_value=sample):
            rel = agent.os_release()
        self.assertEqual(rel["NAME"], "Ubuntu")
        self.assertEqual(rel["VERSION_ID"], "24.04")
        self.assertEqual(agent.os_pretty_name(rel), "Ubuntu 24.04.1 LTS")

    def test_pretty_name_fallback_to_name_version(self):
        self.assertEqual(agent.os_pretty_name({"NAME": "Alpine Linux", "VERSION_ID": "3.22"}), "Alpine Linux 3.22")
        self.assertEqual(agent.os_pretty_name({"NAME": "CustomOS"}), "CustomOS")


class TestPackageManagers(unittest.TestCase):
    def test_apt_list_and_selective_upgrade(self):
        sample = "\n".join([
            "Inst libssl3 [3.0.11-1~deb12u2] (3.0.15-1~deb12u1 Debian-Security:12/stable-security [amd64])",
            "Inst curl [7.88.1-10] (7.88.1-10+deb12u8 Debian:12.8/stable [amd64])",
            "Inst newpkg (1.0-1 Debian:12/stable [amd64])",
        ])
        pm = agent.Apt()
        with mock.patch.object(agent, "sh", return_value=(0, sample)):
            ups = pm.list_updates()
        self.assertEqual(len(ups), 3)
        self.assertTrue(ups[0]["security"])
        self.assertEqual(pm.upgrade_cmds(packages=["curl", "libssl3"]),
                         [["apt-get", "-y", "-o", "Dpkg::Options::=--force-confdef",
                           "-o", "Dpkg::Options::=--force-confold", "install", "--only-upgrade", "--", "curl", "libssl3"]])
        self.assertEqual(len(pm.upgrade_cmds(autoremove=False)), 1)
        self.assertEqual(len(pm.upgrade_cmds(autoremove=True)), 2)

    def test_dnf_list_and_exclude(self):
        check_out = "openssl.x86_64 1:3.0.7-28.el9 baseos\nvim-minimal.x86_64 2:8.2.2637-20.el9 baseos\nObsoleting Packages\nfoo.x86_64 1.0 repo\n"
        sec_out = "RHSA-2026:0001 Important/Sec. openssl-3.0.7-28.el9.x86_64\n"
        pm = agent.Dnf("dnf")
        with mock.patch.object(agent, "sh", side_effect=[(100, check_out), (0, sec_out)]):
            ups = pm.list_updates()
        self.assertEqual(len(ups), 2)
        cmds = pm.upgrade_cmds(autoremove=False, exclude=["kernel"])
        self.assertEqual(cmds, [["dnf", "-y", "upgrade", "--exclude=kernel"]])

    def test_pacman_list_and_ignore(self):
        sample = "linux 6.10.1 -> 6.11.0\nbash 5.2.026 -> 5.2.032\n"
        pm = agent.Pacman()
        with mock.patch.object(agent.shutil, "which", return_value="/usr/bin/checkupdates"), \
             mock.patch.object(agent, "sh", return_value=(0, sample)):
            ups = pm.list_updates()
        self.assertEqual(len(ups), 2)
        self.assertEqual(pm.upgrade_cmds(exclude=["linux"]), [["pacman", "-Syu", "--noconfirm", "--ignore", "linux"]])

    def test_zypper_list_updates(self):
        sample = "S | Repository | Name | Current Version | Available Version | Arch\nv | repo | curl | 8.0.1 | 8.1.0 | x86_64\n"
        with mock.patch.object(agent, "sh", return_value=(0, sample)):
            ups = agent.Zypper().list_updates()
        self.assertEqual(ups, [{"name": "curl", "current": "8.0.1", "version": "8.1.0", "security": False}])

    def test_apk_list_updates(self):
        sample = "Installed:                                Available:\nopenssl-3.3.1-r0 < 3.3.2-r0\n"
        with mock.patch.object(agent, "sh", return_value=(0, sample)):
            ups = agent.Apk().list_updates()
        self.assertEqual(ups, [{"name": "openssl", "current": "openssl-3.3.1-r0", "version": "3.3.2-r0", "security": False}])


class TestMetrics(unittest.TestCase):
    def test_net_monotonic_and_counter_reset(self):
        m = agent.Metrics()
        net1 = "Inter-|\n face |\n  lo: 100 0 0 0 0 0 0 0 100\neth0: 1000 0 0 0 0 0 0 0 2000\n"
        net2 = "Inter-|\n face |\n  lo: 200 0 0 0 0 0 0 0 200\neth0: 3000 0 0 0 0 0 0 0 5000\n"
        net3 = "Inter-|\n face |\neth0: 100 0 0 0 0 0 0 0 50\n"
        with mock.patch.object(agent, "read", side_effect=[net1, net2, net2, net3]), \
             mock.patch.object(agent.time, "monotonic", side_effect=[10.0, 20.0, 20.0, 30.0]):
            self.assertIsNone(m.net())
            self.assertEqual(m.net(), {"rx": 200, "tx": 300})
            self.assertIsNone(m.net())
            self.assertEqual(m.net(), {"rx": 0, "tx": 0})

    def test_cpu_handles_empty_proc_stat(self):
        m = agent.Metrics()
        with mock.patch.object(agent, "read", return_value=""):
            self.assertIsNone(m.cpu())


class TestJobsAndRpc(unittest.TestCase):
    def test_reboot_and_poweroff_cmd_selection(self):
        with mock.patch.object(agent, "has_systemd", return_value=True):
            self.assertEqual(agent.reboot_cmd(), ["systemctl", "reboot"])
            self.assertEqual(agent.poweroff_cmd(), ["systemctl", "poweroff"])

        with mock.patch.object(agent, "has_systemd", return_value=False), \
             mock.patch.object(agent.shutil, "which", side_effect=lambda x: "/sbin/shutdown" if x == "shutdown" else None), \
             mock.patch.object(agent.os.path, "exists", return_value=False):
            self.assertEqual(agent.reboot_cmd(), ["shutdown", "-r", "now"])
            self.assertEqual(agent.poweroff_cmd(), ["shutdown", "-h", "now"])

    def test_job_upgrade_hooks_excludes_and_counts(self):
        fake_pm = mock.MagicMock()
        fake_pm.name = "apt"
        fake_pm.refresh_cmd.return_value = ["apt-get", "-q", "update"]
        fake_pm.upgrade_cmds.return_value = [["apt-get", "upgrade"]]
        fake_pm.list_held.return_value = []
        fake_pm.list_updates.return_value = [
            {"name": "openssl", "security": True},
            {"name": "docker-ce", "security": False},
        ]
        after_inv = {
            "pkg_manager": "apt",
            "updates": [{"name": "docker-ce", "security": False}],
            "reboot_required": True,
        }
        sent = []
        with mock.patch.object(agent, "PM", fake_pm), \
             mock.patch.object(agent, "stream", return_value=0) as stream_mock, \
             mock.patch.object(agent, "inventory", return_value=after_inv), \
             mock.patch.object(agent.LINK, "send", side_effect=sent.append):
            agent.job_upgrade(42, {"exclude": ["docker-ce"], "pre_cmd": "echo before", "post_cmd": "echo after"})

        fake_pm.hold.assert_called_once_with("docker-ce")
        fake_pm.unhold.assert_called_once_with("docker-ce")
        self.assertEqual(stream_mock.call_count, 4)  # pre_cmd, refresh, upgrade, post_cmd
        done = [m for m in sent if m.get("type") == "job_done"][0]
        self.assertEqual(done["result"], {"upgraded": 1, "reboot_required": True})

    def test_job_upgrade_aborts_on_failed_pre_cmd(self):
        fake_pm = mock.MagicMock()
        fake_pm.reboot_required.return_value = False
        sent = []
        with mock.patch.object(agent, "PM", fake_pm), \
             mock.patch.object(agent, "stream", return_value=7), \
             mock.patch.object(agent.LINK, "send", side_effect=sent.append):
            agent.job_upgrade(99, {"pre_cmd": "false"})
        fake_pm.upgrade_cmds.assert_not_called()
        done = [m for m in sent if m.get("type") == "job_done"][0]
        self.assertEqual(done["exit_code"], 7)

    def test_rpc_services_docker_and_proc_kill_guards(self):
        u_out = "nginx.service loaded active running A high performance web server\n"
        f_out = "nginx.service enabled enabled\n"
        with mock.patch.object(agent, "has_systemd", return_value=True), \
             mock.patch.object(agent, "sh", side_effect=[(0, u_out), (0, f_out)]):
            res = agent.rpc_services_list({})
        self.assertEqual(res["manager"], "systemd")
        self.assertEqual(res["services"][0]["enabled"], "enabled")

        with self.assertRaises(ValueError):
            agent.rpc_proc_kill({"pid": 1, "signal": "KILL"})
        with self.assertRaises(ValueError):
            agent.rpc_proc_kill({"pid": os.getpid(), "signal": "TERM"})

    def test_agent_sha_and_download_staging(self):
        sha = agent.agent_sha()
        self.assertEqual(len(sha), 12)
        import tempfile
        with tempfile.TemporaryDirectory() as td:
            fake_target = os.path.join(td, "uc-agent.py")
            with open(fake_target, "wb") as f:
                f.write(b'VERSION = "0.2.0"\ndef main():\n    pass\n')
            new_payload = b'VERSION = "0.2.1"\ndef main():\n    return 1\n'

            class FakeResp:
                def __enter__(self): return self
                def __exit__(self, *a): pass
                def read(self): return new_payload

            with mock.patch.object(agent, "__file__", fake_target), \
                 mock.patch.object(agent.urllib.request, "urlopen", return_value=FakeResp()):
                changed, new_ver, new_sha = agent.download_and_stage_agent("https://hub.example.com")
                self.assertTrue(changed)
                self.assertEqual(new_ver, "0.2.1")
                self.assertEqual(agent.agent_sha(fake_target), new_sha)
                # Second call with identical content reports changed=False
                changed2, _, _ = agent.download_and_stage_agent("https://hub.example.com")
                self.assertFalse(changed2)


class TestWebSocketClient(unittest.TestCase):
    def test_handshake_and_ping_pong_and_text_frame(self):
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.bind(("127.0.0.1", 0))
        srv.listen(1)
        port = srv.getsockname()[1]
        received_from_client = []

        def server_fn():
            conn, _ = srv.accept()
            try:
                data = b""
                while b"\r\n\r\n" not in data:
                    data += conn.recv(4096)
                headers = {}
                for line in data.decode().split("\r\n")[1:]:
                    if ":" in line:
                        k, v = line.split(":", 1)
                        headers[k.strip().lower()] = v.strip()
                accept = base64.b64encode(
                    hashlib.sha1((headers["sec-websocket-key"] + agent.WebSocket.GUID).encode()).digest()
                ).decode()
                conn.sendall(
                    ("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                     "Sec-WebSocket-Accept: %s\r\n\r\n" % accept).encode()
                )
                conn.sendall(struct.pack("!BB", 0x89, 4) + b"ping")
                msg = b'{"type":"refresh"}'
                conn.sendall(struct.pack("!BB", 0x81, len(msg)) + msg)
                b1, b2 = conn.recv(2)
                n = b2 & 0x7F
                mask = conn.recv(4)
                payload = bytes(c ^ mask[i % 4] for i, c in enumerate(conn.recv(n)))
                received_from_client.append((b1 & 0x0F, payload))
            finally:
                conn.close()
                srv.close()

        t = threading.Thread(target=server_fn, daemon=True)
        t.start()
        ws = agent.WebSocket("ws://127.0.0.1:%d/ws/agent" % port, {"Authorization": "Bearer id:sec"})
        try:
            self.assertEqual(ws.recv(), '{"type":"refresh"}')
        finally:
            ws.close()
        t.join(timeout=5)
        self.assertEqual(received_from_client, [(10, b"ping")])


if __name__ == "__main__":
    unittest.main()
