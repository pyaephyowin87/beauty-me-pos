// Production shim: server-side surface of @hatch/space-sdk used by the POS.
// defineAction is a plain descriptor; production/server.ts dispatches it.
// The privileged contract/handler helpers mirror the real SDK's
// server-contract module (same brands and shapes) so the generated
// @space/privileged descriptors and server/src/privileged.ts handlers
// work unchanged; production/server.ts dispatches executePrivileged
// straight to those handlers.
export { z } from "zod";

export const ACTION_BRAND = "@hatch/space-sdk/action/v1";
export const PRIVILEGED_CONTRACT_BRAND =
  "@hatch/space-sdk/privileged-contract/v1";
export const PRIVILEGED_HANDLERS_FORMAT = "hatch-space-privileged-handlers-v1";

export function defineAction(spec) {
  return {
    __brand: ACTION_BRAND,
    request: spec.request,
    response: spec.response,
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    ...(spec.privileged !== undefined ? { privileged: spec.privileged } : {}),
    handler: spec.handler,
  };
}

export function isAction(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    value.__brand === ACTION_BRAND &&
    typeof value.handler === "function"
  );
}

export function definePrivilegedContracts(specs) {
  const contracts = {};
  for (const [name, spec] of Object.entries(specs)) {
    contracts[name] = {
      __brand: PRIVILEGED_CONTRACT_BRAND,
      name,
      request: spec.request,
      response: spec.response,
      ...(spec.capabilities !== undefined
        ? { capabilities: spec.capabilities }
        : {}),
      ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),
    };
  }
  return contracts;
}

export function definePrivilegedHandlers(contracts, handlers) {
  const entries = [];
  for (const [key, handler] of Object.entries(handlers)) {
    if (handler === undefined) {
      continue;
    }
    const contract = contracts[key];
    if (!isPrivilegedContract(contract)) {
      throw new Error(
        `privileged handler '${key}' does not have a contract descriptor`,
      );
    }
    entries.push({
      contract,
      handler,
    });
  }
  return {
    format: PRIVILEGED_HANDLERS_FORMAT,
    entries,
  };
}

export function isPrivilegedContract(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    "__brand" in value &&
    value.__brand === PRIVILEGED_CONTRACT_BRAND
  );
}

export function isPrivilegedHandlers(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    "format" in value &&
    value.format === PRIVILEGED_HANDLERS_FORMAT &&
    Array.isArray(value.entries)
  );
}

export function createPrivilegedExecutor(declared, transport) {
  const declaredNames = new Set((declared ?? []).map((contract) => contract.name));
  return {
    async executePrivileged(contract, args) {
      if (!isPrivilegedContract(contract)) {
        throw new Error(
          "ctx.executePrivileged requires a privileged contract descriptor",
        );
      }
      if (!declaredNames.has(contract.name)) {
        throw new Error(
          `ctx.executePrivileged(${contract.name}) was not declared by this action`,
        );
      }
      const parsedArgs = contract.request.parse(args);
      const result = await transport(contract, parsedArgs);
      return contract.response.parse(result);
    },
  };
}
