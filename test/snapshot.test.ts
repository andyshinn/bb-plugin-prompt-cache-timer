import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { deriveState } from "../src/cache-state.ts";
import { foldEvents, toPublicSnapshot, type ThreadEvent } from "../src/snapshot.ts";

interface Fixture {
  providerId: string;
  threadId: string;
  events: ThreadEvent[];
}
const load = (name: string): Fixture =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));

const claude = load("claude-code");
const codexSingle = load("codex-single-turn");
const codexMulti = load("codex-multi-turn");
const fold = (f: Fixture, events = f.events) => foldEvents(null, f.threadId, f.providerId, events);

const turn = (turnId: string) => ({ kind: "turn", turnId });
const usage = (seq: number, createdAt: number, ttl?: number, turnId = "t1"): ThreadEvent => ({
  seq,
  createdAt,
  type: "thread/tokenUsage/updated",
  scope: turn(turnId),
  data: {
    tokenUsage: {
      last: { inputTokens: 5, cachedInputTokens: 1000, cacheReadInputTokens: 900, cacheWriteInputTokens: 100, outputTokens: 10 },
      ...(ttl === undefined ? {} : { promptCacheTtlMs: ttl }),
    },
  },
});
// `extra` goes on the item, where the SDK puts item/completed's parentToolCallId.
const item = (seq: number, createdAt: number, type: string, turnId = "t1", extra: object = {}): ThreadEvent => ({
  seq,
  createdAt,
  type: "item/completed",
  scope: turn(turnId),
  data: { item: { type, id: `i${seq}`, ...extra } },
});
const turnStarted = (seq: number, createdAt: number, turnId = "t1"): ThreadEvent => ({
  seq,
  createdAt,
  type: "turn/started",
  scope: turn(turnId),
  data: {},
});

test("claude-code fixture: anchor is the last tool item's completion", () => {
  const s = fold(claude);
  assert.equal(s.providerId, "claude-code");
  assert.equal(s.model, "claude-opus-5-5");
  assert.equal(s.serviceTier, "default");
  assert.equal(s.reportedTtlMs, 3_600_000);
  assert.equal(s.usageAt, 1797881249268);
  // commandExecution i3 completed (seq 1304); its agentMessage item/started
  // (1797881249229) lands with the whole block, ~4s later.
  assert.equal(s.anchorAt, 1797881245170);
  assert.equal(s.anchorIsFallback, false);
  assert.equal(s.resetAt, null);
  assert.equal(s.lastSeq, Math.max(...claude.events.map((e) => e.seq)));
  assert.deepEqual(s.lastUsage, {
    inputTokens: 4,
    cachedInputTokens: 499859,
    cacheReadInputTokens: 491386,
    cacheWriteInputTokens: 8473,
    outputTokens: 1154,
  });
});

test("codex fixtures: anchor is the last tool completion, no reported TTL", () => {
  const single = fold(codexSingle);
  assert.equal(single.model, "gpt-6.3-astra");
  assert.equal(single.reportedTtlMs, null);
  assert.equal(single.anchorAt, 1797879781898); // commandExecution i10 completed (seq 51)
  assert.equal(single.anchorIsFallback, false);

  const multi = fold(codexMulti);
  assert.equal(multi.anchorAt, 1797881183611); // commandExecution i4 of the last turn (seq 187)
  assert.equal(multi.usageAt, 1797881186038);
  assert.equal(multi.lastUsage?.cachedInputTokens, 43881);

  // The table resolves Codex gpt-6* to an estimated 30m TTL.
  const state = deriveState({
    snapshot: toPublicSnapshot(multi),
    isRunning: false,
    override: "auto",
    userTable: [],
    settings: { warnPercent: 20, warnMinSeconds: 60, showEstimates: true },
    now: multi.anchorAt! + 60_000,
  });
  assert.equal(state.kind, "warm");
  assert.equal(state.ttl?.estimated, true);
  assert.equal(state.expiresAt, multi.anchorAt! + 30 * 60_000);
});

test("incremental fold equals full fold for every split point", () => {
  for (const f of [claude, codexSingle, codexMulti]) {
    const full = fold(f);
    for (let i = 0; i <= f.events.length; i++) {
      const first = fold(f, f.events.slice(0, i));
      const roundTripped = JSON.parse(JSON.stringify(first)); // as stored in kv
      const resumed = foldEvents(roundTripped, f.threadId, f.providerId, f.events.slice(i));
      assert.deepEqual(resumed, full, `${f.threadId} split at ${i}`);
    }
    // Re-folding already-seen events is a no-op.
    assert.deepEqual(foldEvents(full, f.threadId, f.providerId, f.events), full);
  }
});

test("anchor is turn start for a turn without tools", () => {
  const s = foldEvents(null, "thr", "claude-code", [
    turnStarted(1, 1000),
    item(2, 1800, "reasoning"),
    item(3, 1900, "agentMessage"),
    usage(4, 2000, 300_000),
  ]);
  assert.equal(s.anchorAt, 1000);
  assert.equal(s.anchorIsFallback, false);
});

test("anchor falls back to the usage time when the turn's start and tools are unseen", () => {
  // e.g. a backfill that stopped mid-turn, or a usage event scoped to another turn.
  const s = foldEvents(null, "thr", "codex", [item(1, 1100, "agentMessage"), usage(2, 1500)]);
  assert.equal(s.anchorAt, 1500);
  assert.equal(s.anchorIsFallback, true);

  const otherTurn = foldEvents(null, "thr", "codex", [turnStarted(1, 1000, "t1"), usage(2, 1500, undefined, "t2")]);
  assert.equal(otherTurn.anchorAt, 1500);
  assert.equal(otherTurn.anchorIsFallback, true);

  // Mid-turn backfill with a tool completion still anchors on it.
  const partial = foldEvents(null, "thr", "codex", [item(1, 1200, "commandExecution"), usage(2, 1500)]);
  assert.equal(partial.anchorAt, 1200);
  assert.equal(partial.anchorIsFallback, false);
});

test("anchor ignores tools from an earlier turn and subagent items", () => {
  const s = foldEvents(null, "thr", "claude-code", [
    turnStarted(1, 1000, "t1"),
    item(2, 1100, "commandExecution", "t1"),
    usage(3, 1200, 300_000, "t1"),
    turnStarted(4, 5000, "t2"),
    item(5, 5100, "toolCall", "t2"),
    item(6, 5300, "commandExecution", "t2", { parentToolCallId: "call_1" }), // subagent
    item(7, 5350, "reasoning", "t2"),
    item(8, 5450, "agentMessage", "t2"),
    usage(9, 5500, undefined, "t2"),
  ]);
  assert.equal(s.anchorAt, 5100);
  assert.equal(s.anchorIsFallback, false);

  const noTools = foldEvents(null, "thr", "claude-code", [
    turnStarted(1, 1000, "t1"),
    item(2, 1100, "commandExecution", "t1"),
    usage(3, 1200, 300_000, "t1"),
    turnStarted(4, 5000, "t2"),
    item(5, 5400, "agentMessage", "t2"),
    usage(6, 5500, undefined, "t2"),
  ]);
  assert.equal(noTools.anchorAt, 5000);
});

test("reportedTtlMs carries forward when a later usage omits it", () => {
  const s = foldEvents(null, "thr", "claude-code", [usage(1, 1000, 3_600_000), usage(2, 2000)]);
  assert.equal(s.reportedTtlMs, 3_600_000);
  assert.equal(s.usageAt, 2000);
  const updated = foldEvents(s, "thr", "claude-code", [usage(3, 3000, 300_000, "t2")]);
  assert.equal(updated.reportedTtlMs, 300_000);
});

test("compaction or a context clear after usage resets; the next usage clears it", () => {
  const base = fold(claude);
  const lastSeq = base.lastSeq;
  const compacted = foldEvents(base, claude.threadId, claude.providerId, [
    { seq: lastSeq + 1, createdAt: base.usageAt! + 60_000, type: "thread/compacted", scope: { kind: "thread" }, data: {} },
  ]);
  assert.equal(compacted.resetAt, base.usageAt! + 60_000);
  const state = deriveState({
    snapshot: compacted,
    isRunning: false,
    override: "auto",
    userTable: [],
    settings: { warnPercent: 20, warnMinSeconds: 60, showEstimates: true },
    now: base.usageAt! + 120_000,
  });
  assert.equal(state.kind, "reset");

  const cleared = foldEvents(base, claude.threadId, claude.providerId, [
    { seq: lastSeq + 1, createdAt: base.usageAt! + 1, type: "thread/context/cleared", scope: { kind: "thread" }, data: {} },
  ]);
  assert.equal(cleared.resetAt, base.usageAt! + 1);

  const after = foldEvents(compacted, claude.threadId, claude.providerId, [
    turnStarted(lastSeq + 2, base.usageAt! + 200_000, "tX"),
    usage(lastSeq + 3, base.usageAt! + 210_000, undefined, "tX"),
  ]);
  assert.equal(after.resetAt, null);
  assert.equal(after.reportedTtlMs, 3_600_000);
});

test("model comes from the turn request that preceded the usage", () => {
  const req = (seq: number, model: unknown, serviceTier: unknown = "default"): ThreadEvent => ({
    seq,
    createdAt: seq * 100,
    type: "client/turn/requested",
    scope: { kind: "thread" },
    data: { execution: { model, serviceTier } },
  });
  const s = foldEvents(null, "thr", "codex", [req(1, "gpt-6.3"), usage(2, 200)]);
  assert.equal(s.model, "gpt-6.3");
  // A newer request doesn't change the model until its usage lands.
  const next = foldEvents(s, "thr", "codex", [req(3, "gpt-5.1-codex", "priority")]);
  assert.equal(next.model, "gpt-6.3");
  const landed = foldEvents(next, "thr", "codex", [usage(4, 500, undefined, "t2")]);
  assert.equal(landed.model, "gpt-5.1-codex");
  assert.equal(landed.serviceTier, "priority");
});

test("malformed and unknown events are ignored without throwing", () => {
  const junk = [
    { seq: 1, createdAt: 100, type: "thread/tokenUsage/updated", scope: null, data: null },
    { seq: 2, createdAt: 200, type: "thread/tokenUsage/updated", scope: {}, data: { tokenUsage: { last: { inputTokens: "5" } } } },
    { seq: 3, createdAt: 300, type: "item/completed", scope: 42, data: { item: "nope" } },
    { seq: 4, createdAt: 400, type: "client/turn/requested", scope: { kind: "thread" }, data: { execution: { model: 7 } } },
    { seq: 5, createdAt: "later", type: "thread/compacted", scope: {}, data: {} },
    { seq: Number.NaN, createdAt: 600, type: "thread/compacted", scope: {}, data: {} },
    { seq: 7, createdAt: 700, type: "provider/unhandled", scope: {}, data: { anything: true } },
    { seq: 8, createdAt: 800, type: "thread/tokenUsage/updated", scope: {}, data: { tokenUsage: { last: { inputTokens: -1, cachedInputTokens: 0, outputTokens: 0 } } } },
  ] as unknown as ThreadEvent[];
  const s = foldEvents(null, "thr", "codex", junk);
  assert.equal(s.lastSeq, 8);
  assert.equal(s.usageAt, null);
  assert.equal(s.lastUsage, null);
  assert.equal(s.model, null);
  assert.equal(s.resetAt, null);

  // Junk between good events doesn't disturb the fold.
  const good = fold(codexSingle);
  const shifted = codexSingle.events.map((e) => ({ ...e, seq: e.seq * 10 }));
  const mixed = [...shifted, ...junk.map((e, i) => ({ ...e, seq: i * 10 + 5 }))];
  const withJunk = foldEvents(null, codexSingle.threadId, codexSingle.providerId, mixed);
  assert.equal(withJunk.anchorAt, good.anchorAt);
  assert.equal(withJunk.usageAt, good.usageAt);
  assert.deepEqual(withJunk.lastUsage, good.lastUsage);
});

test("toPublicSnapshot strips fold state", () => {
  const s = fold(codexSingle);
  assert.ok(s.pending);
  assert.equal("pending" in toPublicSnapshot(s), false);
});

test("a new Claude thread shows active on its first turn, before any usage", () => {
  const state = deriveState({
    snapshot: toPublicSnapshot(foldEvents(null, "thr_new", "claude-code", [])),
    isRunning: true,
    override: "auto",
    userTable: [],
    settings: { warnPercent: 20, warnMinSeconds: 60, showEstimates: true },
    now: 0,
  });
  assert.equal(state.kind, "active");
});
