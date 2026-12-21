// Pure presentation of a CacheState: labels, tones, tick intervals, details.
// No React, so tests can import it directly.
import { warnThresholdMs } from "../cache-state.ts";
import { formatAgo, formatRemaining, formatTtl, tickIntervalFor } from "../format.ts";
import type { CacheSnapshot, CacheState, TtlOverride, TtlSource } from "../types.ts";

/** Thread statuses during which the provider keeps refreshing the cache. */
const RUNNING_STATUSES = new Set(["active", "pending", "starting", "stopping"]);

export function isRunningStatus(status: string | null | undefined): boolean {
  return status != null && RUNNING_STATUSES.has(status);
}

export type CacheTone = "active" | "neutral" | "warning" | "expired" | "muted";

export interface CacheLabels {
  /** A few characters for chips and badges: `~42m`, `3:12`, `Expired`. */
  short: string;
  /** A phrase for rows: `42m left`, `Expired 12m ago`, `Cache active`. */
  long: string;
  /** Screen-reader text: `Prompt cache: 42 minutes left`. */
  aria: string;
  tone: CacheTone;
}

export function isShown(state: CacheState): boolean {
  return state.kind !== "unknown" && state.kind !== "hidden";
}

function spokenRemaining(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours} hour${hours === 1 ? "" : "s"}`);
  if (minutes > 0) parts.push(`${minutes} minute${minutes === 1 ? "" : "s"}`);
  if (hours === 0 && minutes < 10 && (seconds > 0 || parts.length === 0)) {
    parts.push(`${seconds} second${seconds === 1 ? "" : "s"}`);
  }
  return parts.join(" ");
}

/** Labels for a state; null for `unknown` and `hidden`, which show nothing. */
export function labelsFor(state: CacheState): CacheLabels | null {
  const estimate = state.ttl?.estimated ? "~" : "";
  const approx = state.ttl?.estimated ? "about " : "";
  switch (state.kind) {
    case "active":
      return { short: "Active", long: "Cache active", aria: "Prompt cache: active, a turn is running", tone: "active" };
    case "warm":
    case "expiring": {
      const remaining = state.remainingMs ?? 0;
      const value = `${estimate}${formatRemaining(remaining)}`;
      return {
        short: value,
        long: `${value} left`,
        aria: `Prompt cache: ${approx}${spokenRemaining(remaining)} left`,
        tone: state.kind === "expiring" ? "warning" : "neutral",
      };
    }
    case "expired": {
      const ago = formatAgo(-(state.remainingMs ?? 0));
      return { short: "Expired", long: `Expired ${ago}`, aria: `Prompt cache: expired ${ago}`, tone: "expired" };
    }
    case "reset":
      return { short: "Reset", long: "Cache reset", aria: "Prompt cache: reset by compaction or a context clear", tone: "muted" };
    case "none":
      return { short: "No cache", long: "No cache", aria: "Prompt cache: the last turn used no cache", tone: "muted" };
    case "unknown":
    case "hidden":
      return null;
  }
}

/**
 * The snapshot key a component re-renders on: its labels and kind. With
 * `granularity: "kind"` only state changes count (for visibility hooks).
 */
export function renderKey(state: CacheState, granularity: "label" | "kind"): string {
  if (granularity === "kind") return state.kind;
  const labels = labelsFor(state);
  return labels ? `${state.kind}|${labels.long}` : state.kind;
}

/**
 * How soon a countdown needs its next tick: the label cadence from
 * `tickIntervalFor`, but no later than the warm → expiring or → expired edge.
 */
export function nextTickMs(state: CacheState, warnPercent: number, warnMinSeconds: number): number {
  switch (state.kind) {
    case "warm": {
      const remaining = state.remainingMs ?? 0;
      const ttl = state.ttl?.ttlMs ?? 0;
      const untilWarn = remaining - warnThresholdMs(ttl, warnPercent, warnMinSeconds);
      return Math.max(1000, Math.min(tickIntervalFor(remaining), untilWarn));
    }
    case "expiring":
      return Math.max(1000, Math.min(tickIntervalFor(state.remainingMs), state.remainingMs ?? 0));
    case "expired":
      // "Expired 12m ago" moves by the minute; the sidebar's recent window too.
      return 30_000;
    default:
      return Infinity;
  }
}

const SOURCE_LABELS: Record<TtlSource, string> = {
  override: "Your override",
  reported: "Reported by provider",
  userTable: "Your TTL table (estimate)",
  defaultTable: "Built-in table (estimate)",
};

export function sourceLabel(source: TtlSource): string {
  return SOURCE_LABELS[source];
}

/** `1h TTL (reported)`, `~30m TTL (estimate)`. */
export function ttlSummary(state: CacheState): string | null {
  if (!state.ttl) return null;
  const { ttlMs, source, estimated } = state.ttl;
  const tag = source === "override" ? "override" : source === "reported" ? "reported" : "estimate";
  return `${estimated ? "~" : ""}${formatTtl(ttlMs)} TTL (${tag})`;
}

export const OVERRIDE_LABELS: Record<TtlOverride, string> = {
  auto: "Auto",
  "5m": "5 min",
  "30m": "30 min",
  "1h": "1 hour",
  "12h": "12 hours",
  "24h": "24 hours",
  hide: "Hide",
};

export function formatClockTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
}

function formatTokens(n: number): string {
  return n.toLocaleString();
}

export interface DetailLine {
  label: string;
  value: string;
}

/**
 * The popover / tooltip detail lines: TTL, source, last request start,
 * expiry, last-turn cache tokens. `serverToClient` converts server times back
 * to the local clock for display.
 */
export function detailLines(
  state: CacheState,
  snapshot: CacheSnapshot | null,
  serverToClientMs: number,
): DetailLine[] {
  const lines: DetailLine[] = [];
  if (state.ttl) {
    lines.push({ label: "TTL", value: `${state.ttl.estimated ? "~" : ""}${formatTtl(state.ttl.ttlMs)}` });
    lines.push({
      label: "Source",
      value: state.ttl.note ? `${sourceLabel(state.ttl.source)}: ${state.ttl.note}` : sourceLabel(state.ttl.source),
    });
  }
  if (snapshot?.anchorAt != null) {
    const prefix = snapshot.anchorIsFallback ? "≈ " : "";
    lines.push({ label: "Last request", value: `${prefix}${formatClockTime(snapshot.anchorAt - serverToClientMs)}` });
  }
  if (state.expiresAt != null) {
    const verb = state.kind === "expired" ? "Expired" : "Expires";
    lines.push({ label: verb, value: formatClockTime(state.expiresAt - serverToClientMs) });
  }
  const usage = snapshot?.lastUsage;
  if (usage) {
    const read = usage.cacheReadInputTokens ?? usage.cachedInputTokens;
    lines.push({ label: "Cache read", value: `${formatTokens(read)} tokens` });
    if (usage.cacheWriteInputTokens !== undefined) {
      lines.push({ label: "Cache write", value: `${formatTokens(usage.cacheWriteInputTokens)} tokens` });
    }
  }
  return lines;
}

/** Plain-text tooltip for rows and badges. */
export function tooltipText(state: CacheState, snapshot: CacheSnapshot | null, serverToClientMs: number): string {
  const labels = labelsFor(state);
  const head = [labels?.long, ttlSummary(state)].filter(Boolean).join(" · ");
  const lines = detailLines(state, snapshot, serverToClientMs).map((line) => `${line.label}: ${line.value}`);
  const footer = "The TTL is an upper bound; the provider may evict the cache sooner.";
  return [head, ...lines, footer].filter(Boolean).join("\n");
}
