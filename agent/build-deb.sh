#!/bin/sh
# Build the native Debian/Ubuntu/Raspberry Pi OS (.deb) package for the Update Center agent.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
DB_PATH=:memory: node "$ROOT/scripts/build-deb.js" "${1:-$ROOT/dist}"
