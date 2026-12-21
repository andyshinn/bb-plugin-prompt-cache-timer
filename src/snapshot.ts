// Pure event folding: thread events → CacheSnapshot (SPEC §3, §5.2).
// Anchor: the later of the final turn's `turn/started` and its last tool-ish
// `item/completed`, since that is when the turn's last model request started.
// No SDK runtime imports, so tests run it directly.
import { z } from "zod";
import type { CacheSnapshot, UsageBreakdown } from "./types.ts";

/** The event types the server reads (SPEC §3). */
export const SNAPSHOT_EVENT_TYPES = [
  "thread/tokenUsage/updated",
  "client/turn/requested",
  "turn/started",
  "turn/completed",
  "item/completed",
  "thread/compacted",
  "thread/context/cleared",
] as const;

/** The subset of a thread event row the fold reads. `data` is untrusted. */
export interface ThreadEvent {
  seq: number;
  createdAt: number;
  type: string;
  data: unknown;
  scope?: unknown;
}

/**
 * Fold state for the turn in progress, persisted with the snapshot so a fold
 * that resumes mid-turn gives the same result as one over the whole log.
 */
export interface TurnTracker {
  turnId: string | null;
  /** `createdAt` of this turn's `turn/started`, when seen. */
  turnStartedAt: number | null;
  /** `createdAt` of the latest tool-ish `item/completed` in this turn. */
  lastToolDoneAt: number | null;
  /** Model and tier of the most recent `client/turn/requested`. */
  requestedModel: string | null;
  requestedServiceTier: string | null;
}

/** What the server stores: the public snapshot plus the fold's turn state. */
export interface StoredSnapshot extends CacheSnapshot {
  pending?: TurnTracker;
}

/** Items that don't end with a tool result sent back to the model. */
const NON_TOOL_ITEM_TYPES = new Set(["agentMessage", "reasoning", "userMessage", "plan", "contextCompaction"]);

const scopeSchema = z.object({ kind: z.literal("turn"), turnId: z.string() });
const num = z.number().finite().nonnegative();
const usageSchema = z.object({
  tokenUsage: z.object({
    last: z.object({
      inputTokens: num,
      cachedInputTokens: num,
      cacheReadInputTokens: num.optional(),
      cacheWriteInputTokens: num.optional(),
      outputTokens: num,
    }),
    promptCacheTtlMs: z.number().finite().positive().optional(),
  }),
});
const requestedSchema = z.object({
  execution: z.object({
    model: z.string().min(1).max(200).nullish(),
    serviceTier: z.string().min(1).max(100).nullish(),
  }),
});
// The SDK puts `parentToolCallId` on the item for item/completed; accept the
// envelope-level field too, which other item events use.
const itemSchema = z.object({
  item: z.object({ type: z.string(), parentToolCallId: z.string().optional() }),
  parentToolCallId: z.string().optional(),
});

function turnIdOf(scope: unknown): string | null {
  const parsed = scopeSchema.safeParse(scope);
  return parsed.success ? parsed.data.turnId : null;
}

export function emptySnapshot(threadId: string, providerId: string | null): StoredSnapshot {
  return {
    threadId,
    providerId,
    model: null,
    serviceTier: null,
    anchorAt: null,
    anchorIsFallback: false,
    usageAt: null,
    reportedTtlMs: null,
    lastUsage: null,
    resetAt: null,
    lastSeq: 0,
  };
}

/** Strip fold-internal state before sending a snapshot to clients. */
export function toPublicSnapshot(snapshot: StoredSnapshot): CacheSnapshot {
  const { pending: _pending, ...rest } = snapshot;
  return rest;
}

function freshTracker(turnId: string | null, prev: TurnTracker | undefined, turnStartedAt: number | null = null): TurnTracker {
  return {
    turnId,
    turnStartedAt,
    lastToolDoneAt: null,
    requestedModel: prev?.requestedModel ?? null,
    requestedServiceTier: prev?.requestedServiceTier ?? null,
  };
}

/**
 * Fold `events` onto `prev`. Events at or below `prev.lastSeq` are skipped, so
 * `fold(fold(null, a), b)` equals `fold(null, a ++ b)` for any split. Unknown
 * types and malformed `data` are ignored (but still advance `lastSeq`).
 */
export function foldEvents(
  prev: StoredSnapshot | CacheSnapshot | null,
  threadId: string,
  providerId: string | null,
  events: readonly ThreadEvent[],
): StoredSnapshot {
  const s: StoredSnapshot = prev
    ? { ...prev, pending: (prev as StoredSnapshot).pending ? { ...(prev as StoredSnapshot).pending! } : undefined }
    : emptySnapshot(threadId, providerId);
  s.threadId = threadId;
  if (providerId) s.providerId = providerId;
  let tracker: TurnTracker = s.pending ?? freshTracker(null, undefined);

  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  for (const event of sorted) {
    if (typeof event?.seq !== "number" || !Number.isFinite(event.seq) || event.seq <= s.lastSeq) continue;
    s.lastSeq = event.seq;
    const at = typeof event.createdAt === "number" && Number.isFinite(event.createdAt) ? event.createdAt : null;
    if (at === null) continue;
    const turnId = turnIdOf(event.scope);

    switch (event.type) {
      case "client/turn/requested": {
        const parsed = requestedSchema.safeParse(event.data);
        if (!parsed.success) break;
        const { model, serviceTier } = parsed.data.execution;
        if (model) tracker.requestedModel = model;
        if (serviceTier) tracker.requestedServiceTier = serviceTier;
        // Before any usage, the requested model is the best we have.
        if (s.usageAt === null) {
          s.model = tracker.requestedModel;
          s.serviceTier = tracker.requestedServiceTier;
        }
        break;
      }
      case "turn/started":
        tracker = freshTracker(turnId, tracker, at);
        break;
      case "item/completed": {
        const parsed = itemSchema.safeParse(event.data);
        if (!parsed.success || parsed.data.item.parentToolCallId || parsed.data.parentToolCallId) break; // subagent items aren't the main cache
        if (turnId !== null && turnId !== tracker.turnId) tracker = freshTracker(turnId, tracker);
        // A tool result goes back to the model in a new request that starts now.
        if (!NON_TOOL_ITEM_TYPES.has(parsed.data.item.type)) tracker.lastToolDoneAt = at;
        break;
      }
      case "thread/tokenUsage/updated": {
        const parsed = usageSchema.safeParse(event.data);
        if (!parsed.success) break;
        const { last, promptCacheTtlMs } = parsed.data.tokenUsage;
        const usage: UsageBreakdown = {
          inputTokens: last.inputTokens,
          cachedInputTokens: last.cachedInputTokens,
          outputTokens: last.outputTokens,
        };
        if (last.cacheReadInputTokens !== undefined) usage.cacheReadInputTokens = last.cacheReadInputTokens;
        if (last.cacheWriteInputTokens !== undefined) usage.cacheWriteInputTokens = last.cacheWriteInputTokens;
        const sameTurn = turnId === null || turnId === tracker.turnId;
        // The last request starts after the last tool result, or at turn start.
        const starts = sameTurn
          ? [tracker.turnStartedAt, tracker.lastToolDoneAt].filter((t): t is number => typeof t === "number" && t <= at)
          : [];
        const candidate = starts.length > 0 ? Math.max(...starts) : null;
        s.lastUsage = usage;
        s.usageAt = at;
        s.anchorAt = candidate ?? at;
        s.anchorIsFallback = candidate === null;
        if (promptCacheTtlMs !== undefined) s.reportedTtlMs = promptCacheTtlMs;
        s.resetAt = null;
        if (tracker.requestedModel) s.model = tracker.requestedModel;
        if (tracker.requestedServiceTier) s.serviceTier = tracker.requestedServiceTier;
        break;
      }
      case "thread/compacted":
      case "thread/context/cleared":
        s.resetAt = at;
        break;
      default:
        break;
    }
  }
  s.pending = tracker;
  return s;
}
