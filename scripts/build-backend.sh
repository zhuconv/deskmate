#!/bin/sh
# Builds the background service the app ships (backend/, a Rust program). `nsh run`, `nsh test` and `nsh package`
# take it from backend/target/release/deskmate-backend, so run this first, and again after changing backend/.
# Extra arguments go to cargo (--offline, for one).
set -eu
cd "$(dirname "$0")/../backend"
cargo build --release "$@"
