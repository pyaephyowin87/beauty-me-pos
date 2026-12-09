#!/usr/bin/env bash
# Writes the deployable production tree (for GitHub -> Render) from this
# demo artifact repo. Usage:
#   bash scripts/make-production-tree.sh [destination]
# Default destination: ~/workspace/goals/beauty-me-new-pos-replacement/hidden_files/pos-production
#
# Included: package.json, bun.lock, bunfig.toml, tsconfig files, client/,
# server/, drizzle/ migrations, render.yaml, Dockerfile, production/,
# vendor/, scripts/, README-PRODUCTION.md.
# Excluded: node_modules, app.db (demo data — production starts empty),
# audits, space.json, AGENTS.md, DATA-PLAN.md, icon files, build output.
set -euo pipefail

SRC="$(cd "$(dirname "$0")/.." && pwd)"
DEST="${1:-$HOME/workspace/goals/beauty-me-new-pos-replacement/hidden_files/pos-production}"

# Regenerate the Postgres schema so it can never drift from schema.ts.
(cd "$SRC" && bun scripts/generate-pg-schema.mjs)

mkdir -p "$DEST"
rsync -a --delete \
  --exclude node_modules \
  --exclude .bun-cache \
  --exclude .git \
  --exclude 'app.db*' \
  --exclude audits \
  --exclude .space-build \
  --exclude .space-build-cvm \
  --exclude .harness \
  --exclude client/dist \
  --exclude client/dist-cvm \
  --exclude server/dist \
  --exclude '*.tsbuildinfo' \
  --exclude 'icon.*' \
  --exclude .xmds-icon \
  --exclude DATA-PLAN.md \
  --exclude AGENTS.md \
  --exclude space.json \
  "$SRC/" "$DEST/"

# Swap in Postgres schema + production package.json, then regenerate the
# lockfile for the production dependency set.
(cd "$DEST" && bun scripts/prepare-production.mjs && bun install)

echo "production tree ready: $DEST"
