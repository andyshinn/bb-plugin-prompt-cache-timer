// TTL lookup tables: built-in defaults plus the user's `ttlTable` setting.
import type { TtlOverride, TtlTableRow } from "./types.ts";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

const NAMED_TTLS: Record<string, number> = {
  "5m": 5 * MINUTE,
  "30m": 30 * MINUTE,
  "1h": HOUR,
  "12h": 12 * HOUR,
  "24h": 24 * HOUR,
};

/** Upper bound on any TTL we accept, so a typo can't make a timer run for years. */
export const MAX_TTL_MS = 7 * 24 * HOUR;

/** `"5m" | "30m" | "1h" | "12h" | "24h"` or a positive integer of ms. */
export function parseTtl(value: unknown): number | null {
  if (typeof value === "string" && Object.hasOwn(NAMED_TTLS, value)) return NAMED_TTLS[value]!;
  if (typeof value === "number" && Number.isInteger(value) && value > 0 && value <= MAX_TTL_MS) {
    return value;
  }
  return null;
}

/** ms for an override, null for `auto` and `hide`. */
export function overrideTtlMs(override: TtlOverride): number | null {
  return override === "auto" || override === "hide" ? null : NAMED_TTLS[override]!;
}

export interface DefaultTableRow extends TtlTableRow {
  note: string;
}

/** Built-in defaults (SPEC §5.1). First match wins. */
export const DEFAULT_TTL_TABLE: readonly DefaultTableRow[] = [
  { provider: "claude-code", ttlMs: 5 * MINUTE, note: "Claude Code: 5 min default when not reported" },
  { provider: "pi", ttlMs: 5 * MINUTE, note: "Pi: short retention default" },
  { provider: "codex", model: "gpt-5.6*", ttlMs: 30 * MINUTE, note: "Codex: 30 min (OpenAI GPT-5.6+ minimum)" },
  { provider: "codex", model: "gpt-6*", ttlMs: 30 * MINUTE, note: "Codex: 30 min (OpenAI GPT-5.6+ minimum)" },
  { provider: "codex", model: "gpt-7*", ttlMs: 30 * MINUTE, note: "Codex: 30 min (OpenAI GPT-5.6+ minimum)" },
  { provider: "codex", ttlMs: 5 * MINUTE, note: "Codex: 5 min (in-memory retention, older models)" },
];

/** Case-insensitive glob where `*` matches any run of characters. */
export function globMatch(pattern: string, value: string): boolean {
  const escaped = pattern
    .toLowerCase()
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`).test(value.toLowerCase());
}

export function matchRow<Row extends TtlTableRow>(
  rows: readonly Row[],
  providerId: string | null,
  model: string | null,
): Row | null {
  if (!providerId) return null;
  for (const row of rows) {
    if (row.provider !== providerId && row.provider !== "*") continue;
    if (row.model === undefined || row.model === "*") return row;
    if (model !== null && globMatch(row.model, model)) return row;
  }
  return null;
}

export type ParseTableResult = { ok: true; rows: TtlTableRow[] } | { ok: false; error: string };

/**
 * Parse the `ttlTable` setting: a JSON array of
 * `{ provider: string, model?: string, ttl: "5m"|"30m"|"1h"|"12h"|"24h"|<ms> }`.
 */
export function parseTtlTable(raw: string): ParseTableResult {
  let value: unknown;
  try {
    value = JSON.parse(raw.trim() === "" ? "[]" : raw);
  } catch {
    return { ok: false, error: "TTL table must be valid JSON" };
  }
  if (!Array.isArray(value)) return { ok: false, error: "TTL table must be a JSON array" };
  if (value.length > 100) return { ok: false, error: "TTL table can have at most 100 rows" };
  const rows: TtlTableRow[] = [];
  for (const [index, item] of value.entries()) {
    const at = `Row ${index + 1}`;
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return { ok: false, error: `${at} must be an object` };
    }
    const { provider, model, ttl } = item as Record<string, unknown>;
    if (typeof provider !== "string" || provider.trim() === "" || provider.length > 100) {
      return { ok: false, error: `${at}: "provider" must be a non-empty string` };
    }
    if (model !== undefined && (typeof model !== "string" || model.length > 200)) {
      return { ok: false, error: `${at}: "model" must be a string glob` };
    }
    const ttlMs = parseTtl(ttl);
    if (ttlMs === null) {
      return { ok: false, error: `${at}: "ttl" must be 5m, 30m, 1h, 12h, 24h or positive ms up to 7 days` };
    }
    rows.push({ provider: provider.trim(), ...(model === undefined ? {} : { model }), ttlMs });
  }
  return { ok: true, rows };
}
