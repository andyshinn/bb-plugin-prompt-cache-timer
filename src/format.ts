// Duration formatting for the countdown (SPEC §4.1).

/** `1h 05m` at >= 1 h, `42m` at >= 10 min, `m:ss` below. Negative clamps to 0:00. */
export function formatRemaining(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (minutes >= 10) return `${minutes}m`;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/** TTL label: `5m`, `30m`, `1h`, `12h`, `1h 30m`, or with seconds for custom values (`15s`, `2m 30s`). */
export function formatTtl(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);
  return parts.join(" ");
}

/** "12m ago" style, for expired timers. */
export function formatAgo(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/** How often a countdown needs to re-render to keep its label exact. */
export function tickIntervalFor(remainingMs: number | null): number {
  if (remainingMs === null || remainingMs <= 0) return 30_000;
  return remainingMs >= 11 * 60_000 ? 30_000 : 1_000;
}
