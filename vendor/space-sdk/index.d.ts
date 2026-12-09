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

/** Per-invocation context production/server.ts passes to every handler. */
export interface Ctx {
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
  executePrivileged(contract: unknown, args: unknown): Promise<unknown>;
}

export interface ActionDefinition<
  Req extends z.ZodType = z.ZodType,
  Res extends z.ZodType = z.ZodType,
> {
  readonly __brand: string;
  readonly request: Req;
  readonly response: Res;
  readonly description?: string;
  readonly handler: (ctx: Ctx, args: z.infer<Req>) => Promise<z.infer<Res>>;
}

export declare function defineAction<Req extends z.ZodType, Res extends z.ZodType>(spec: {
  request: Req;
  response: Res;
  description?: string;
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
