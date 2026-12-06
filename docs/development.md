# Development & releases

## Project layout
```
server/          hub (Node.js ESM, no build step)
  index.js       HTTP server, static files, .deb endpoint, WebSocket upgrade
  api.js         REST API, RPC relay, bulk actions, validation
  agents.js      agent connections, RPCs, metrics, alerts
  actions.js     jobs, reboot policy/windows, scheduled reboots, approvals
  cron.js        5-field POSIX cron parser & maintenance-window helpers
  deb.js         zero-dependency .deb package builder for the Linux agent
  scheduler.js   scheduled upgrades, reboots, agent push-updates, checks
  discord.js     Discord bot + webhook
  notify.js      activity log + UI + Discord fan-out
  ui.js          browser WebSocket + terminal relay
  db.js auth.js  SQLite schema, sessions/passwords
public/          web UI (vanilla JS, hash router)
agent/           uc-agent.py (Python 3.7+, stdlib only), install.sh, build-deb.sh
scripts/         build-deb.js, release-docker.sh
deploy/          Caddyfile
docs/            guides
test/            hub integration/scheduler tests (node:test) + agent unit tests (unittest)
```
Read `CONTEXT.md` for design decisions and the project history.

## Run locally
```bash
npm install
npm start                    # http://localhost:8080
npm run build:deb            # builds dist/update-center-agent_<version>_all.deb
```
Test the native `.deb` / installer in a Debian container:
```bash
docker run -d --name uc-test --add-host=host.docker.internal:host-gateway debian:12 sleep infinity
docker exec uc-test sh -c 'apt-get update && apt-get install -y curl python3 procps'
docker exec uc-test sh -c 'curl -fsSL http://host.docker.internal:8080/agent/update-center-agent.deb -o /tmp/a.deb && dpkg -i /tmp/a.deb'
docker exec uc-test uc-agent enroll --hub http://host.docker.internal:8080 --token TOKEN
docker exec -d uc-test uc-agent run
```

## Building the Hub Docker image
Only the Hub runs in Docker; Linux agents install natively (`.deb` or `install.sh`).
```bash
docker build -t update-center-hub:dev .
```
Multi-arch build and push to Docker Hub:
```bash
./scripts/release-docker.sh
```

## Releasing with GitHub Actions
`.github/workflows/docker.yml` builds and pushes `thekingziga/update-center-hub` for `linux/amd64`, `linux/arm64`, and `linux/arm/v7` when a `v*` tag is pushed.

```bash
# bump "version" in package.json and VERSION in agent/uc-agent.py
git commit -am "Release 0.2.2"
git tag v0.2.2
git push && git push --tags
```

## Checks
```bash
for f in server/*.js public/app.js scripts/*.js test/*.js; do node --check "$f"; done
npm test
npm run build:deb
python3 -m py_compile agent/uc-agent.py
python3 -m unittest discover -s test -v
sh -n agent/install.sh agent/build-deb.sh scripts/release-docker.sh
```
