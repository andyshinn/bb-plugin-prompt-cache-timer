import { test } from "node:test";
import assert from "node:assert/strict";
import { deriveState, resolveTtl, sidebarBadgeVisible, warnThresholdMs } from "../src/cache-state.ts";
import { formatRemaining, formatTtl } from "../src/format.ts";
import { globMatch, HOUR, MINUTE, parseTtlTable } from "../src/ttl-table.ts";
import { readSettings } from "../src/settings.ts";
import { DEFAULT_SETTINGS, type CacheSnapshot } from "../src/types.ts";

const base: CacheSnapshot = {
  threadId: "thr_1",
  providerId: "claude-code",
  model: "claude-opus-5-5",
  serviceTier: null,
  anchorAt: 1_000_000,
  anchorIsFallback: false,
  usageAt: 1_010_000,
  reportedTtlMs: HOUR,
  lastUsage: { inputTokens: 6, cachedInputTokens: 400_000, cacheReadInputTokens: 398_000, cacheWriteInputTokens: 2_000, outputTokens: 500 },
  resetAt: null,
  lastSeq: 10,
};
const settings = { warnPercent: 20, warnMinSeconds: 60, showEstimates: true };
const derive = (over: Partial<Parameters<typeof deriveState>[0]> = {}) =>
  deriveState({ snapshot: base, isRunning: false, override: "auto", userTable: [], settings, now: base.anchorAt! + 10 * MINUTE, ...over });

test("resolveTtl order: override > reported > user table > default table", () => {
  const snap = { providerId: "codex", model: "gpt-6.3-astra", reportedTtlMs: null };
  assert.equal(resolveTtl({ override: "1h", snapshot: { ...snap, reportedTtlMs: 5 * MINUTE }, userTable: [], showEstimates: true })?.source, "override");
  assert.deepEqual(resolveTtl({ override: "auto", snapshot: { ...snap, reportedTtlMs: 5 * MINUTE }, userTable: [], showEstimates: true }), { ttlMs: 5 * MINUTE, source: "reported", estimated: false });
  assert.equal(resolveTtl({ override: "auto", snapshot: snap, userTable: [{ provider: "codex", ttlMs: HOUR }], showEstimates: true })?.ttlMs, HOUR);
  const d = resolveTtl({ override: "auto", snapshot: snap, userTable: [], showEstimates: true });
  assert.equal(d?.ttlMs, 30 * MINUTE);
  assert.equal(d?.estimated, true);
  assert.equal(resolveTtl({ override: "auto", snapshot: { ...snap, model: "gpt-5.1-codex" }, userTable: [], showEstimates: true })?.ttlMs, 5 * MINUTE);
  assert.equal(resolveTtl({ override: "auto", snapshot: snap, userTable: [], showEstimates: false }), null);
  assert.equal(resolveTtl({ override: "auto", snapshot: { ...snap, providerId: "acp" }, userTable: [], showEstimates: true }), null);
});

test("deriveState transitions", () => {
  assert.equal(derive().kind, "warm");
  assert.equal(derive().remainingMs, 50 * MINUTE);
  assert.equal(derive({ now: base.anchorAt! + 50 * MINUTE }).kind, "expiring");
  assert.equal(derive({ now: base.anchorAt! + HOUR }).kind, "expired");
  assert.equal(derive({ isRunning: true }).kind, "active");
  assert.equal(derive({ override: "hide" }).kind, "hidden");
  assert.equal(derive({ snapshot: { ...base, resetAt: base.usageAt! + 1 } }).kind, "reset");
  assert.equal(derive({ snapshot: { ...base, lastUsage: { inputTokens: 9, cachedInputTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 1 } } }).kind, "none");
  assert.equal(derive({ snapshot: null }).kind, "unknown");
  assert.equal(derive({ snapshot: { ...base, providerId: "acp", reportedTtlMs: null } }).kind, "unknown");
});

test("providers without a TTL show nothing in any state (OpenCode, ACP)", () => {
  const acp = { ...base, providerId: "acp-opencode", reportedTtlMs: null };
  const zero = { inputTokens: 9, cachedInputTokens: 0, outputTokens: 1 };
  assert.equal(derive({ snapshot: null, isRunning: true }).kind, "unknown");
  assert.equal(derive({ snapshot: acp, isRunning: true }).kind, "unknown");
  assert.equal(derive({ snapshot: { ...acp, resetAt: acp.usageAt! + 1 } }).kind, "unknown");
  assert.equal(derive({ snapshot: { ...acp, lastUsage: zero } }).kind, "unknown");
});

test("warn threshold uses the larger of percent and seconds", () => {
  assert.equal(warnThresholdMs(5 * MINUTE, 20, 60), 60_000);
  assert.equal(warnThresholdMs(HOUR, 20, 60), 12 * MINUTE);
  assert.equal(warnThresholdMs(HOUR, 0, 0), 0);
});

test("sidebar badge modes", () => {
  const warm = derive();
  const recent = derive({ now: base.anchorAt! + HOUR + 5 * MINUTE });
  const old = derive({ now: base.anchorAt! + 3 * HOUR });
  assert.equal(sidebarBadgeVisible(warm, "off", 30), false);
  assert.equal(sidebarBadgeVisible(warm, "warm", 30), true);
  assert.equal(sidebarBadgeVisible(recent, "warm", 30), false);
  assert.equal(sidebarBadgeVisible(recent, "warmAndRecent", 30), true);
  assert.equal(sidebarBadgeVisible(old, "warmAndRecent", 30), false);
  assert.equal(sidebarBadgeVisible(old, "always", 30), true);
});

test("formatting", () => {
  assert.equal(formatRemaining(42 * MINUTE + 30_000), "42m");
  assert.equal(formatRemaining(3 * MINUTE + 12_000), "3:12");
  assert.equal(formatRemaining(HOUR + 5 * MINUTE), "1h 05m");
  assert.equal(formatRemaining(-5), "0:00");
  assert.equal(formatTtl(HOUR), "1h");
  assert.equal(formatTtl(5 * MINUTE), "5m");
  assert.equal(formatTtl(15_000), "15s");
  assert.equal(formatTtl(90 * MINUTE), "1h 30m");
  assert.equal(formatTtl(2 * MINUTE + 30_000), "2m 30s");
});

test("ttl table parsing and globs", () => {
  assert.equal(globMatch("gpt-6*", "GPT-6.3-astra"), true);
  assert.equal(globMatch("gpt-6*", "gpt-5.6"), false);
  assert.equal(globMatch("a.b", "axb"), false);
  const ok = parseTtlTable('[{"provider":"codex","model":"gpt-6*","ttl":"1h"},{"provider":"acp","ttl":120000}]');
  assert.ok(ok.ok);
  assert.equal(ok.ok && ok.rows[1]!.ttlMs, 120_000);
  assert.equal(parseTtlTable("").ok, true);
  assert.equal(parseTtlTable("{").ok, false);
  assert.equal(parseTtlTable('[{"provider":"x","ttl":"2h"}]').ok, false);
  for (const inherited of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    assert.equal(parseTtlTable(`[{"provider":"x","ttl":"${inherited}"}]`).ok, false, inherited);
  }
});

test("readSettings ignores bad values", () => {
  assert.deepEqual(readSettings(undefined), DEFAULT_SETTINGS);
  const s = readSettings({ sidebarBadge: "nope", warnPercent: 500, showInfoRow: false });
  assert.equal(s.sidebarBadge, "warmAndRecent");
  assert.equal(s.warnPercent, 20);
  assert.equal(s.showInfoRow, false);
});
