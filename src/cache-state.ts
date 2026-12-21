// Pure TTL resolution and live-state derivation (SPEC §5.1, §5.3).
// Shared by the app and tests; no React, no SDK.
import { DEFAULT_TTL_TABLE, matchRow, overrideTtlMs } from "./ttl-table.ts";
import type {
  CacheSnapshot,
  CacheState,
  ResolvedTtl,
  TimerSettings,
  TtlOverride,
  TtlTableRow,
} from "./types.ts";

export interface ResolveTtlInput {
  override: TtlOverride;
  snapshot: Pick<CacheSnapshot, "providerId" | "model" | "reportedTtlMs">;
  userTable: readonly TtlTableRow[];
  showEstimates: boolean;
}

/** Override → reported → user table → built-in table → null. */
export function resolveTtl({ override, snapshot, userTable, showEstimates }: ResolveTtlInput): ResolvedTtl | null {
  const overrideMs = overrideTtlMs(override);
  if (overrideMs !== null) return { ttlMs: overrideMs, source: "override", estimated: false };
  if (snapshot.reportedTtlMs !== null && snapshot.reportedTtlMs > 0) {
    return { ttlMs: snapshot.reportedTtlMs, source: "reported", estimated: false };
  }
  if (!showEstimates) return null;
  const userRow = matchRow(userTable, snapshot.providerId, snapshot.model);
  if (userRow) return { ttlMs: userRow.ttlMs, source: "userTable", estimated: true, note: "From your TTL table" };
  const defaultRow = matchRow(DEFAULT_TTL_TABLE, snapshot.providerId, snapshot.model);
  if (defaultRow) {
    return { ttlMs: defaultRow.ttlMs, source: "defaultTable", estimated: true, note: defaultRow.note };
  }
  return null;
}

export interface DeriveStateInput {
  snapshot: CacheSnapshot | null;
  /** Thread runtime status; "running"/"pending"-like statuses mean active. */
  isRunning: boolean;
  override: TtlOverride;
  userTable: readonly TtlTableRow[];
  settings: Pick<TimerSettings, "warnPercent" | "warnMinSeconds" | "showEstimates">;
  /** Current time on the server's clock (client now + skew). */
  now: number;
}

const UNKNOWN: CacheState = { kind: "unknown", ttl: null, remainingMs: null, expiresAt: null };

/** Remaining time at or below which the state turns `expiring`. */
export function warnThresholdMs(ttlMs: number, warnPercent: number, warnMinSeconds: number): number {
  return Math.max(warnMinSeconds * 1000, (Math.min(100, Math.max(0, warnPercent)) / 100) * ttlMs);
}

export function deriveState(input: DeriveStateInput): CacheState {
  const { snapshot, isRunning, override, userTable, settings, now } = input;
  if (override === "hide") return { kind: "hidden", ttl: null, remainingMs: null, expiresAt: null };
  if (!snapshot) return UNKNOWN;

  const ttl = resolveTtl({ override, snapshot, userTable, showEstimates: settings.showEstimates });
  // No TTL (OpenCode, ACP, unknown providers): show nothing in any state.
  if (!ttl) return UNKNOWN;
  if (isRunning) return { kind: "active", ttl, remainingMs: null, expiresAt: null };
  if (snapshot.usageAt === null || snapshot.anchorAt === null) return UNKNOWN;

  if (snapshot.resetAt !== null && snapshot.resetAt >= snapshot.usageAt) {
    return { kind: "reset", ttl, remainingMs: null, expiresAt: null };
  }
  const usage = snapshot.lastUsage;
  if (
    usage &&
    usage.cachedInputTokens === 0 &&
    (usage.cacheReadInputTokens ?? 0) === 0 &&
    (usage.cacheWriteInputTokens ?? 0) === 0
  ) {
    return { kind: "none", ttl, remainingMs: null, expiresAt: null };
  }

  const expiresAt = snapshot.anchorAt + ttl.ttlMs;
  const remainingMs = expiresAt - now;
  if (remainingMs <= 0) return { kind: "expired", ttl, remainingMs, expiresAt };
  const kind = remainingMs <= warnThresholdMs(ttl.ttlMs, settings.warnPercent, settings.warnMinSeconds)
    ? "expiring"
    : "warm";
  return { kind, ttl, remainingMs, expiresAt };
}

/** Whether the sidebar badge shows for a state under the `sidebarBadge` setting. */
export function sidebarBadgeVisible(
  state: CacheState,
  mode: TimerSettings["sidebarBadge"],
  recentExpiredMinutes: number,
): boolean {
  switch (mode) {
    case "off":
      return false;
    case "warm":
      return state.kind === "warm" || state.kind === "expiring";
    case "warmAndRecent":
      if (state.kind === "warm" || state.kind === "expiring") return true;
      return state.kind === "expired" && state.remainingMs !== null &&
        -state.remainingMs <= recentExpiredMinutes * 60_000;
    case "always":
      return state.kind !== "unknown" && state.kind !== "hidden";
  }
}
