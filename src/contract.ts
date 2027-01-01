// RPC contract shared by server.ts (handlers) and app.tsx (type-only import).
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { CACHE_STATE_KINDS, TTL_OVERRIDES } from "./types.ts";

const usageSchema = z.object({
  inputTokens: z.number(),
  cachedInputTokens: z.number(),
  cacheReadInputTokens: z.number().optional(),
  cacheWriteInputTokens: z.number().optional(),
  outputTokens: z.number(),
});

export const snapshotSchema = z.object({
  threadId: z.string(),
  providerId: z.string().nullable(),
  model: z.string().nullable(),
  serviceTier: z.string().nullable(),
  anchorAt: z.number().nullable(),
  anchorIsFallback: z.boolean(),
  usageAt: z.number().nullable(),
  reportedTtlMs: z.number().nullable(),
  lastUsage: usageSchema.nullable(),
  resetAt: z.number().nullable(),
  lastSeq: z.number(),
});

export const ttlOverrideSchema = z.enum(TTL_OVERRIDES);

/** One row of the keyed `threadCache` read. */
export const threadCacheRowSchema = z.object({
  snapshot: snapshotSchema.nullable(),
  override: ttlOverrideSchema,
  /** Server clock when the row was produced; the app derives clock skew from it. */
  serverNow: z.number(),
});
export type ThreadCacheRow = z.infer<typeof threadCacheRowSchema>;

/** Tag for one thread's row; the server invalidates it when the snapshot or override changes. */
export const threadTag = (threadId: string) => `thread:${threadId}`;

export const rpcContract = defineRpcContract({
  /** Keyed by thread id. Returns a row for every requested id. */
  threadCache: {
    input: z.object({ keys: z.array(z.string().min(1).max(64)).max(500) }).strict(),
    output: z.record(z.string(), threadCacheRowSchema),
    keyTags: (key: string) => [threadTag(key)],
  },
  /**
   * For other plugins (`bb.sdk.plugins.callRpc`): the state of each thread as
   * if it were idle, by this plugin's settings. Callers know themselves
   * whether the thread is running. Keyed by thread id.
   */
  cacheState: {
    input: z.object({ keys: z.array(z.string().min(1).max(64)).max(500) }).strict(),
    output: z.record(z.string(), z.enum(CACHE_STATE_KINDS)),
  },
  setOverride: {
    input: z.object({ threadId: z.string().min(1).max(64), override: ttlOverrideSchema }).strict(),
    output: z.object({ override: ttlOverrideSchema }),
  },
});
