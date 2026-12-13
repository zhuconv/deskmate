#!/bin/sh
# Copies Deskmate's backend (zhuconv/deskmate-server) into backend/, the copy the app ships and runs on a Mac
# without a checkout of it. Run it before a release; it names the commit it copied in backend/SOURCE.
#   scripts/sync-backend.sh [checkout]      (default ~/.local/share/deskmate)
set -eu
src="${1:-$HOME/.local/share/deskmate}"
here="$(cd "$(dirname "$0")/.." && pwd)"
if [ -n "$(git -C "$src" status --porcelain -- server.py index.html)" ]; then
  echo "sync-backend: $src has uncommitted changes to server.py or index.html; commit them first" >&2
  exit 1
fi
cp "$src/server.py" "$src/index.html" "$here/backend/"
echo "zhuconv/deskmate-server $(git -C "$src" rev-parse HEAD)" > "$here/backend/SOURCE"
echo "sync-backend: copied $(cat "$here/backend/SOURCE")"
