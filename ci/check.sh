#!/usr/bin/env bash
set -euo pipefail

if [[ "${1-}" != /* || -e "$1" ]]; then
  echo 'Usage: ci/check.sh ABSOLUTE_NEW_EVIDENCE_DIRECTORY' >&2
  exit 2
fi
evidence_dir="$1"
mkdir -m 700 "$evidence_dir"
node -e 'if (process.platform !== "linux" || process.arch !== "x64" || process.version !== "v24.19.0") process.exit(2)'
df -h .
npm ci --ignore-scripts
npm run check > "$evidence_dir/check.log" 2>&1
npm pack --pack-destination "$evidence_dir" > "$evidence_dir/pack.log" 2>&1
set -- "$evidence_dir"/*.tgz
test "$#" -eq 1 && test -f "$1"
npm run --silent smoke:package -- "$1" > "$evidence_dir/package-smoke.json"
