// Shared types for the server and the app. Pure TypeScript, no runtime deps.

/** The token counts bb reports in `thread/tokenUsage/updated` (`tokenUsage.last`). */
export interface UsageBreakdown {
  inputTokens: number;
  cachedInputTokens: number;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
  outputTokens: number;
}

/**
 * What the server knows about one thread's prompt cache, derived from its
 * event log. TTL resolution and the live state happen later (cache-state.ts),
 * because they depend on settings, the per-thread override and the clock.
 */
export interface CacheSnapshot {
  threadId: string;
  providerId: string | null;
  /** Model of the latest turn, from `client/turn/requested`. */
  model: string | null;
  serviceTier: string | null;
  /** Estimated start (ms) of the last model request that touched the cache. */
  anchorAt: number | null;
  /** True when `anchorAt` fell back to the usage event time (see SPEC §5.2). */
  anchorIsFallback: boolean;
  /** `createdAt` of the latest `thread/tokenUsage/updated`. */
  usageAt: number | null;
  /** `promptCacheTtlMs` from the latest usage event that carried it. */
  reportedTtlMs: number | null;
  lastUsage: UsageBreakdown | null;
  /** Latest `thread/compacted` or `thread/context/cleared` after `usageAt`. */
  resetAt: number | null;
  /** Highest event seq folded into this snapshot. */
  lastSeq: number;
}

/** Per-thread override stored in thread plugin metadata (key `ttlOverride`). */
export const TTL_OVERRIDES = ["auto", "5m", "30m", "1h", "12h", "24h", "hide"] as const;
export type TtlOverride = (typeof TTL_OVERRIDES)[number];

export type TtlSource = "override" | "reported" | "userTable" | "defaultTable";

export interface ResolvedTtl {
  ttlMs: number;
  source: TtlSource;
  /** True for table-derived values; the UI prefixes them with `~`. */
  estimated: boolean;
  /** Human note for tooltips, e.g. "OpenAI 30-min minimum for GPT-5.6+". */
  note?: string;
}

export const CACHE_STATE_KINDS = ["active", "warm", "expiring", "expired", "reset", "none", "unknown", "hidden"] as const;
export type CacheStateKind = (typeof CACHE_STATE_KINDS)[number];

export interface CacheState {
  kind: CacheStateKind;
  ttl: ResolvedTtl | null;
  /** ms until expiry; negative once expired; null when not counting down. */
  remainingMs: number | null;
  expiresAt: number | null;
}

/** One row of the user's `ttlTable` setting (after parsing). */
export interface TtlTableRow {
  provider: string;
  /** Glob on the model id: `*` matches any run of characters. Omitted = any. */
  model?: string;
  ttlMs: number;
}

export type SidebarBadgeMode = "off" | "warm" | "warmAndRecent" | "always";

/** Effective non-secret settings, as both sides read them. */
export interface TimerSettings {
  showComposerChip: boolean;
  showContextItem: boolean;
  showInfoRow: boolean;
  sidebarBadge: SidebarBadgeMode;
  recentExpiredMinutes: number;
  warnPercent: number;
  warnMinSeconds: number;
  showEstimates: boolean;
  /** Raw JSON string; parse with `parseTtlTable`. */
  ttlTable: string;
}

export const DEFAULT_SETTINGS: TimerSettings = {
  showComposerChip: true,
  showContextItem: true,
  showInfoRow: true,
  sidebarBadge: "warmAndRecent",
  recentExpiredMinutes: 30,
  warnPercent: 20,
  warnMinSeconds: 60,
  showEstimates: true,
  ttlTable: "[]",
};
