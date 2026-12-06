// Pure Node.js Debian (.deb) package builder — zero external dependencies.
// Generates a standard `Architecture: all` package (`!<arch>` ar + control.tar.gz + data.tar.gz)
// containing /opt/update-center/uc-agent.py, /usr/local/bin/uc-agent, and uc-agent.service.
import { gzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { bundledAgent } from './db.js';

const AGENT_FILE = resolve(import.meta.dirname, '..', 'agent', 'uc-agent.py');

function writeOctal(buf, offset, length, value) {
  const str = value.toString(8).padStart(length - 1, '0') + '\0';
  buf.write(str, offset, length, 'ascii');
}

function tarEntry(name, contentBuf, { mode = 0o644, mtime = 1700000000, isDir = false } = {}) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8');
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0); // uid = 0 (root)
  writeOctal(header, 116, 8, 0); // gid = 0 (root)
  writeOctal(header, 124, 12, isDir ? 0 : contentBuf.length);
  writeOctal(header, 136, 12, mtime);
  header.fill(0x20, 148, 156); // spaces while computing checksum
  header[156] = isDir ? 0x35 : 0x30; // '5' = directory, '0' = regular file
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  header.write('root\0', 265, 5, 'ascii');
  header.write('root\0', 297, 5, 'ascii');

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  const chk = sum.toString(8).padStart(6, '0') + '\0 ';
  header.write(chk, 148, 8, 'ascii');

  if (isDir || contentBuf.length === 0) return header;
  const pad = (512 - (contentBuf.length % 512)) % 512;
  return pad ? Buffer.concat([header, contentBuf, Buffer.alloc(pad, 0)]) : Buffer.concat([header, contentBuf]);
}

function buildTarGz(entries, mtime) {
  const parts = entries.map((e) =>
    tarEntry(e.name, e.data ? Buffer.from(e.data) : Buffer.alloc(0), { mode: e.mode, mtime, isDir: !!e.isDir })
  );
  parts.push(Buffer.alloc(1024, 0)); // end-of-archive marker
  return gzipSync(Buffer.concat(parts), { level: 9 });
}

function arMember(name, dataBuf, mtime) {
  const head = Buffer.alloc(60, 0x20);
  head.write(name.slice(0, 16), 0, 'ascii');
  head.write(String(mtime).slice(0, 12), 16, 'ascii');
  head.write('0', 28, 'ascii');       // uid
  head.write('0', 34, 'ascii');       // gid
  head.write('100644', 40, 'ascii');  // mode
  head.write(String(dataBuf.length), 48, 'ascii');
  head[58] = 0x60; // '`'
  head[59] = 0x0a; // '\n'
  return dataBuf.length % 2 === 1
    ? Buffer.concat([head, dataBuf, Buffer.from('\n')])
    : Buffer.concat([head, dataBuf]);
}

let cachedDeb = { sha: '', version: '', filename: '', buffer: null };

export function getAgentDeb() {
  const b = bundledAgent();
  if (cachedDeb.buffer && cachedDeb.sha === b.sha && cachedDeb.version === b.version) return cachedDeb;

  const agentBuf = readFileSync(AGENT_FILE);
  const mtime = Math.floor(Date.now() / 1000);

  const wrapper = `#!/bin/sh\nexec /usr/bin/env python3 /opt/update-center/uc-agent.py "$@"\n`;
  const unit = `[Unit]
Description=Update Center agent
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/bin/env python3 /opt/update-center/uc-agent.py run
Restart=always
RestartSec=5
KillMode=process

[Install]
WantedBy=multi-user.target
`;

  const installedKb = Math.max(4, Math.ceil((agentBuf.length + wrapper.length + unit.length) / 1024));
  const control = `Package: update-center-agent
Version: ${b.version}
Section: admin
Priority: optional
Architecture: all
Depends: python3
Installed-Size: ${installedKb}
Maintainer: Update Center <noreply@localhost>
Homepage: https://github.com/thekingziga/Update-Center
Description: Update Center native Linux management agent
 Connects outbound to an Update Center hub to manage package updates,
 scheduled reboots, systemd services, processes, and a root web terminal.
`;

  const postinst = `#!/bin/sh
set -e
if [ "$1" = "configure" ] && command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  systemctl daemon-reload || true
  if [ -f /etc/update-center/agent.json ]; then
    systemctl enable uc-agent >/dev/null 2>&1 || true
    systemctl restart uc-agent || true
  else
    echo "update-center-agent installed. Enroll and start with:"
    echo "  sudo uc-agent enroll --hub https://YOUR-HUB --token <TOKEN>"
    echo "  sudo systemctl enable --now uc-agent"
  fi
fi
exit 0
`;

  const prerm = `#!/bin/sh
set -e
if [ "$1" = "remove" ] && command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  systemctl disable --now uc-agent >/dev/null 2>&1 || true
fi
exit 0
`;

  const postrm = `#!/bin/sh
set -e
if [ "$1" = "purge" ]; then
  rm -rf /etc/update-center /opt/update-center/__pycache__
fi
if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
  systemctl daemon-reload >/dev/null 2>&1 || true
fi
exit 0
`;

  const controlTarGz = buildTarGz([
    { name: './', mode: 0o755, isDir: true },
    { name: './control', data: control, mode: 0o644 },
    { name: './postinst', data: postinst, mode: 0o755 },
    { name: './prerm', data: prerm, mode: 0o755 },
    { name: './postrm', data: postrm, mode: 0o755 },
  ], mtime);

  const dataTarGz = buildTarGz([
    { name: './', mode: 0o755, isDir: true },
    { name: './opt/', mode: 0o755, isDir: true },
    { name: './opt/update-center/', mode: 0o755, isDir: true },
    { name: './opt/update-center/uc-agent.py', data: agentBuf, mode: 0o700 },
    { name: './usr/', mode: 0o755, isDir: true },
    { name: './usr/local/', mode: 0o755, isDir: true },
    { name: './usr/local/bin/', mode: 0o755, isDir: true },
    { name: './usr/local/bin/uc-agent', data: wrapper, mode: 0o755 },
    { name: './etc/', mode: 0o755, isDir: true },
    { name: './etc/systemd/', mode: 0o755, isDir: true },
    { name: './etc/systemd/system/', mode: 0o755, isDir: true },
    { name: './etc/systemd/system/uc-agent.service', data: unit, mode: 0o644 },
  ], mtime);

  const buffer = Buffer.concat([
    Buffer.from('!<arch>\n', 'ascii'),
    arMember('debian-binary', Buffer.from('2.0\n', 'ascii'), mtime),
    arMember('control.tar.gz', controlTarGz, mtime),
    arMember('data.tar.gz', dataTarGz, mtime),
  ]);

  const filename = `update-center-agent_${b.version}_all.deb`;
  cachedDeb = { sha: b.sha, version: b.version, filename, buffer };
  return cachedDeb;
}
