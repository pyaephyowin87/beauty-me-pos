# Beauty & Me POS — production (Render)

The demo Muse artifact and this production tree share the same screens,
actions and POS behavior. Production differs only in runtime:

| | Demo artifact | Production |
| --- | --- | --- |
| Database | SQLite (`app.db`) | Render Postgres via `DATABASE_URL` |
| Schema | `server/src/schema.ts` (SQLite) | generated Postgres schema swapped in as `schema.ts` |
| Photos | Muse blobs | Postgres table `__pos_blobs`, served at `/blobs/*` |
| Server | Muse runtime | `production/server.ts` (Bun) |
| `@hatch/space-sdk` | real SDK | `vendor/space-sdk` shim (same surface this app uses) |

## Deploy

`render.yaml` is the Blueprint: web service **beauty-me-pos** (Starter,
Docker, auto-deploy on push to `main`, health check `/healthz`) +
Postgres **beauty-me-pos-db** (Basic-256mb). `DATABASE_URL` is wired
from the database into the web service. The Dockerfile builds with Bun
1.3.10: `bun install && bun run build` (typecheck + client bundle),
then starts with `bun run start` (`bun production/server.ts`).

## Migrations

At every start, before opening the port, `production/migrate.ts`
applies any `drizzle/*.sql` files not yet recorded in `__pos_migrations`
(in filename order, one transaction per file). The migration files stay
the demo's SQLite-dialect Drizzle migrations; the runner translates the
few SQLite-isms this codebase uses (AUTOINCREMENT → identity, `*_at`
integer → bigint epoch-ms, REAL → double precision, INSERT OR IGNORE →
ON CONFLICT DO NOTHING, strftime/julianday epoch defaults). A fresh
database therefore starts clean — only the migrations' own seed rows
(business locations, Walk-In customer) exist; no demo data.

## Updating production

1. Make and test the change in the demo artifact first.
2. If `server/src/schema.ts` changed, run
   `bun scripts/generate-pg-schema.mjs` (the tree script does this too).
3. Refresh this tree: `bash scripts/make-production-tree.sh`
4. Commit and push to `main` — Render auto-deploys; new migrations run
   at startup. Data-model changes briefly restart the service, so push
   those after shop hours.

## Notes

- Staff login is the POS's own (phone + password/PIN); there is no
  extra gate in front of the site. Keep the URL unlisted.
- Photo URLs (`/blobs/...`) are unguessable timestamped keys but not
  signed; they hold product/invoice photos only.
- `db.batch()` in production runs inside a real Postgres transaction
  on the invocation's connection, matching the demo's atomic batch.
