// Production shim types for the @hatch/space-sdk surface the POS uses.
// In production ctx.db is a Drizzle node-postgres database (plus a batch()
// helper production/server.ts adds); the demo artifact typechecks against
// the real SDK instead.
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";

export { z };

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type SpaceDb<TSchema extends Record<string, unknown> = Record<string, never>> =
  NodePgDatabase<TSchema> & {
    batch: (statements: readonly unknown[]) => Promise<unknown[]>;
  };

export type SpaceDbAccessor = <
  TSchema extends Record<string, unknown> = Record<string, never>,
>() => SpaceDb<TSchema>;

export interface BlobMetadata {
  key: string;
  contentType: string;
  size: number;
  sizeBytes: number;
  etag: string;
  visibility: "private" | "public";
  createdAtMs: number;
  updatedAtMs: number;
  public: boolean;
}

export interface BlobClient {
  put(
    key: string,
    data: string | ArrayBuffer | ArrayBufferView | Blob,
    options?: { contentType?: string; public?: boolean },
  ): Promise<void>;
  getUrl(key: string, options?: { expiresInSeconds?: number; public?: boolean }): Promise<string>;
  delete(key: string): Promise<void>;
  head(key: string): Promise<BlobMetadata | null>;
  list(prefix?: string): Promise<BlobMetadata[]>;
}

// --- Privileged functions (mirrors the real SDK's server-contract) ---
// Descriptors are the portable contract action code imports (via the
// generated @space/privileged module) and passes to
// ctx.executePrivileged(...); the host-capable implementations live in
// server/src/privileged.ts, which production/server.ts dispatches to
// directly (in the demo the runtime runs them in a separate bundle).
export declare const PRIVILEGED_CONTRACT_BRAND: "@hatch/space-sdk/privileged-contract/v1";

export interface PrivilegedContract<
  Name extends string = string,
  Req extends z.ZodType = z.ZodType,
  Res extends z.ZodType = z.ZodType,
> {
  readonly __brand: typeof PRIVILEGED_CONTRACT_BRAND;
  readonly name: Name;
  readonly request: Req;
  readonly response: Res;
  readonly capabilities?: readonly string[];
  readonly timeoutMs?: number;
}

export type PrivilegedContractSpec<
  Req extends z.ZodType = z.ZodType,
  Res extends z.ZodType = z.ZodType,
> = {
  readonly request: Req;
  readonly response: Res;
  readonly capabilities?: readonly string[];
  readonly timeoutMs?: number;
};

export type PrivilegedContractsFor<
  Specs extends Record<string, PrivilegedContractSpec>,
> = {
  readonly [Name in keyof Specs & string]: PrivilegedContract<
    Name,
    Specs[Name]["request"],
    Specs[Name]["response"]
  >;
};

export type PrivilegedRequest<C extends PrivilegedContract> = z.infer<C["request"]>;
export type PrivilegedResponse<C extends PrivilegedContract> = z.infer<C["response"]>;

export interface PrivilegedExecutor {
  executePrivileged<C extends PrivilegedContract>(
    contract: C,
    args: PrivilegedRequest<C>,
  ): Promise<PrivilegedResponse<C>>;
}

export type PrivilegedTransport = <C extends PrivilegedContract>(
  contract: C,
  args: PrivilegedRequest<C>,
) => Promise<unknown>;

export declare const PRIVILEGED_HANDLERS_FORMAT: "hatch-space-privileged-handlers-v1";

export type PrivilegedHandler<C extends PrivilegedContract = PrivilegedContract> = (
  args: PrivilegedRequest<C>,
) => Promise<PrivilegedResponse<C>> | PrivilegedResponse<C>;

export type PrivilegedHandlersFor<Contracts extends Record<string, PrivilegedContract>> = {
  readonly [Name in keyof Contracts]?: PrivilegedHandler<Contracts[Name]>;
};

export interface PrivilegedHandlerEntry<C extends PrivilegedContract = PrivilegedContract> {
  readonly contract: C;
  readonly handler: PrivilegedHandler<C>;
}

export interface PrivilegedHandlers {
  readonly format: typeof PRIVILEGED_HANDLERS_FORMAT;
  readonly entries: readonly PrivilegedHandlerEntry[];
}

export declare function definePrivilegedContracts<
  const Specs extends Record<string, PrivilegedContractSpec>,
>(specs: Specs): PrivilegedContractsFor<Specs>;

export declare function definePrivilegedHandlers<
  const Contracts extends Record<string, PrivilegedContract>,
>(contracts: Contracts, handlers: PrivilegedHandlersFor<Contracts>): PrivilegedHandlers;

export declare function isPrivilegedContract(value: unknown): value is PrivilegedContract;
export declare function isPrivilegedHandlers(value: unknown): value is PrivilegedHandlers;
export declare function createPrivilegedExecutor(
  declared: readonly PrivilegedContract[] | undefined,
  transport: PrivilegedTransport,
): PrivilegedExecutor;

/** Per-invocation context production/server.ts passes to every handler. */
export interface Ctx extends PrivilegedExecutor {
  readonly slug: string;
  readonly invocationId: string;
  readonly spaceDir: string;
  readonly db: SpaceDbAccessor;
  readonly blobs: BlobClient;
  readonly viewer?: unknown;
  invalidateQueries(invalidation?: unknown): void;
  emit(data: JsonValue): void;
  // Unused by this app in production; present so the type matches the demo.
  readonly agent: unknown;
  readonly inference: unknown;
  readonly tool: unknown;
}

export interface ActionDefinition<
  Req extends z.ZodType = z.ZodType,
  Res extends z.ZodType = z.ZodType,
> {
  readonly __brand: string;
  readonly request: Req;
  readonly response: Res;
  readonly description?: string;
  readonly privileged?: readonly PrivilegedContract[];
  readonly handler: (ctx: Ctx, args: z.infer<Req>) => Promise<z.infer<Res>>;
}

export declare function defineAction<Req extends z.ZodType, Res extends z.ZodType>(spec: {
  request: Req;
  response: Res;
  description?: string;
  privileged?: readonly PrivilegedContract[];
  handler: (ctx: Ctx, args: z.infer<Req>) => Promise<z.infer<Res>>;
}): ActionDefinition<Req, Res>;

export type ActionsModule = Record<
  string,
  Omit<ActionDefinition, "handler"> & {
    handler: (ctx: Ctx, args: never) => Promise<unknown>;
  }
>;

export type ActionRequest<A extends { request: z.ZodType }> = z.infer<A["request"]>;
export type ActionResponse<A extends { response: z.ZodType }> = z.infer<A["response"]>;
