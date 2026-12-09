// Production shim types for the browser surface of @hatch/space-sdk.
import type { QueryClient } from "@tanstack/react-query";
import type { CSSProperties, ReactElement } from "react";
import type { input as ZodInput, ZodType } from "zod";

export declare class SpaceActionError extends Error {
  readonly status: number;
  readonly retrySafe: boolean;
  readonly issues: readonly unknown[];
  readonly detail: string;
  constructor(message: string, status?: number);
}

export declare const spaceQueryClient: QueryClient;

export type ApiRequest<C extends Record<string, (args: never) => Promise<unknown>>, K extends keyof C> =
  Parameters<C[K]>[0];
export type ApiResponse<C extends Record<string, (args: never) => Promise<unknown>>, K extends keyof C> =
  Awaited<ReturnType<C[K]>>;

type ClientActionShape = { request: ZodType; response: ZodType };
export type ActionClient<A extends Record<string, ClientActionShape>> = {
  [K in keyof A]: (args: ZodInput<A[K]["request"]>) => Promise<import("zod").infer<A[K]["response"]>>;
};

export declare function createActionClient<A extends Record<string, ClientActionShape>>(options?: {
  endpoint?: string;
  fetch?: typeof globalThis.fetch;
}): ActionClient<A>;

export declare function bytesToBase64(bytes: Uint8Array): string;
export declare function fileToBase64(
  file: Blob,
): Promise<{ dataBase64: string; mimeType: string }>;

export interface SafeAreaTopScrimProps {
  variant?: "gradient" | "blur" | "inset";
  backgroundColor?: string;
  zIndex?: number;
  className?: string;
  style?: CSSProperties;
}
export declare function SafeAreaTopScrim(props: SafeAreaTopScrimProps): ReactElement;

export declare function setFailureNoticeText(
  fn: (error: unknown, message: string) => string,
): void;
export declare function getSpaceViewer(): Promise<null>;
export declare function subscribeSpaceViewer(listener: (viewer: null) => void): () => void;
