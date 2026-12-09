// Production shim: server-side surface of @hatch/space-sdk used by the POS.
// defineAction is a plain descriptor; production/server.ts dispatches it.
export { z } from "zod";

export const ACTION_BRAND = "@hatch/space-sdk/action/v1";

export function defineAction(spec) {
  return { __brand: ACTION_BRAND, ...spec };
}

export function isAction(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    value.__brand === ACTION_BRAND &&
    typeof value.handler === "function"
  );
}
