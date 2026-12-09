// Turns a copy of this repo into the deployable production tree, in
// place. Idempotent: running it on an already-prepared tree is a no-op.
//
// What changes (and nothing else — screens, actions and POS behavior
// are byte-identical to the demo):
//   1. server/src/schema.ts   <- server/src/schema.pg.ts (Postgres schema;
//      regenerate with scripts/generate-pg-schema.mjs after schema edits)
//   2. server/src/actions.ts  -> BatchItem<"sqlite"> becomes
//      BatchItem<"pg"> (type-only; runtime code untouched)
//   3. package.json           -> production name/scripts/deps:
//      @hatch/space-sdk points at the local vendor/space-sdk shim instead
//      of the demo-only /opt path, and the pg driver is added.
//
// Used by scripts/make-production-tree.sh (GitHub tree) and by the
// Dockerfile (so the image builds the same from either tree).
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

await copyFile(join(root, "server", "src", "schema.pg.ts"), join(root, "server", "src", "schema.ts"));

const actionsPath = join(root, "server", "src", "actions.ts");
const actions = await readFile(actionsPath, "utf8");
await writeFile(actionsPath, actions.replaceAll('BatchItem<"sqlite">', 'BatchItem<"pg">'));

const pkgPath = join(root, "package.json");
const pkg = JSON.parse(await readFile(pkgPath, "utf8"));

pkg.name = "beauty-me-pos";
pkg.scripts = {
  typecheck:
    "bun x tsc --noEmit -p client/tsconfig.json && bun x tsc --noEmit -p production/tsconfig.json",
  build: "bun run typecheck && bun ./client/build.mjs",
  start: "bun production/server.ts",
};
pkg.dependencies = {
  ...pkg.dependencies,
  "@hatch/space-sdk": "file:./vendor/space-sdk",
  pg: "8.16.3",
  xlsx: "0.18.5",
};
pkg.devDependencies = {
  ...pkg.devDependencies,
  "@types/pg": "8.15.5",
};

await writeFile(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
console.log("[prepare-production] schema.ts = Postgres schema, package.json = production");
