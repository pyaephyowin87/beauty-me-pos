// Production shim: build-time macro deriving form-input attributes from
// each action's Zod request schema (same contract as the demo SDK).
// Imported with { type: "macro" }; Bun inlines the result while bundling.
import { createRequire } from "node:module";
import { join } from "node:path";

const WRAPPERS = new Set(["optional", "nullable", "default", "prefault", "readonly", "catch"]);
const INTEGER_FORMATS = new Set(["safeint", "int32", "uint32", "int64", "uint64"]);

export function actionFields() {
  const actionsPath = join(process.cwd(), "server", "src", "actions.ts");
  const loaded = createRequire(join(process.cwd(), "package.json"))(actionsPath);
  if (loaded.Actions === undefined) {
    throw new Error(`actionFields: ${actionsPath} does not export \`Actions\``);
  }
  const fields = {};
  for (const [action, definition] of Object.entries(loaded.Actions)) {
    fields[action] = describeRequest(definition.request);
  }
  return fields;
}

function describeRequest(schema) {
  if (schema?._zod?.def.type !== "object") return {};
  return describe(schema, "", new Set());
}

function describe(start, name, active, parentOptional = false) {
  let node = start;
  let optional = parentOptional;
  while (WRAPPERS.has(node._zod.def.type) && node._zod.def.innerType !== undefined) {
    if (node._zod.def.type !== "readonly" && node._zod.def.type !== "catch") {
      optional = true;
    }
    node = node._zod.def.innerType;
  }
  const def = node._zod.def;
  if (def.type === "object" && def.shape !== undefined) {
    if (active.has(node)) return {};
    active.add(node);
    const fields = {};
    for (const [field, child] of Object.entries(def.shape)) {
      fields[field] = describe(child, field, active, optional);
    }
    active.delete(node);
    return fields;
  }
  if (def.type === "array" && def.element !== undefined) {
    return describe(def.element, name, active, true);
  }
  return scalar(node, name, optional);
}

function scalar(node, name, optional) {
  const props = { name };
  const bag = node._zod.bag;
  if (node._zod.def.type === "string") {
    if (bag.minimum !== undefined && bag.minimum > 0) {
      props.minLength = bag.minimum;
      if (!optional) props.required = true;
    }
    if (bag.maximum !== undefined) props.maxLength = bag.maximum;
    if (bag.format === "email" || bag.format === "url") {
      props.type = bag.format;
      if (!optional) props.required = true;
    }
    return props;
  }
  if (node._zod.def.type === "number") {
    const integer = bag.format !== undefined && INTEGER_FORMATS.has(bag.format);
    const step = integer ? 1 : 0;
    props.type = "number";
    props.step = integer ? 1 : "any";
    if (!optional) props.required = true;
    const min = tightest(Math.max, bag.minimum, bag.exclusiveMinimum, step);
    const max = tightest(Math.min, bag.maximum, bag.exclusiveMaximum, -step);
    if (min !== undefined) props.min = min;
    if (max !== undefined) props.max = max;
  }
  return props;
}

function tightest(pick, inclusive, exclusive, integerStep) {
  const bounds = [
    inclusive,
    exclusive === undefined ? undefined : exclusive + integerStep,
  ].filter(
    (bound) =>
      bound !== undefined && Number.isFinite(bound) && Math.abs(bound) < Number.MAX_SAFE_INTEGER,
  );
  return bounds.length === 0 ? undefined : bounds.reduce(pick);
}
