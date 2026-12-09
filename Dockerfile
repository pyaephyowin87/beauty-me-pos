# Beauty & Me POS production image (Render, runtime: docker).
# Bun runs the TypeScript server directly; the build step typechecks
# and bundles the client to client/dist.
FROM oven/bun:1.3.10

WORKDIR /app

COPY . .

# Idempotent: swaps in the Postgres schema + production package.json
# (a no-op on the already-prepared production tree).
RUN bun scripts/prepare-production.mjs \
 && bun install \
 && bun run build

ENV NODE_ENV=production
# Render injects PORT; production/server.ts reads it (default 3000).
EXPOSE 3000

CMD ["bun", "run", "start"]
