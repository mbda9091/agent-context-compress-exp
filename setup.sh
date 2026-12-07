#!/bin/sh
set -eu

CDPATH= cd -- "$(dirname -- "$0")"
./.security/setup.sh
exec pnpm install --frozen-lockfile --ignore-scripts
