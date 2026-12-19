#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 24 LTS is required. Install it from https://nodejs.org/ and run setup again." >&2
  exit 1
fi
exec node setup.mjs "$@"
