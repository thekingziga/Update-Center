#!/bin/sh
# Build and push multi-arch Docker Hub images (linux/amd64, linux/arm64, linux/arm/v7).
# Usage: ./scripts/release-docker.sh [dockerhub-user]
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT"

USER_NS="${1:-thekingziga}"
VERSION=$(node -p "require('./package.json').version")

echo "Building & pushing $USER_NS/update-center-hub:$VERSION (+ :latest) and $USER_NS/update-center-agent:$VERSION (+ :latest)…"

if ! docker buildx inspect uc-builder >/dev/null 2>&1; then
  docker buildx create --use --name uc-builder
else
  docker buildx use uc-builder
fi

docker buildx build --platform linux/amd64,linux/arm64,linux/arm/v7 \
  -t "$USER_NS/update-center-hub:$VERSION" \
  -t "$USER_NS/update-center-hub:latest" \
  --push .

docker buildx build --platform linux/amd64,linux/arm64,linux/arm/v7 \
  -t "$USER_NS/update-center-agent:$VERSION" \
  -t "$USER_NS/update-center-agent:latest" \
  --push agent

echo "Published v$VERSION to Docker Hub!"
