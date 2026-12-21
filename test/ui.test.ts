// Pure frontend helpers: ticker cadence, clock skew, labels (SPEC §5.4, §8).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createSkewEstimator } from "../src/ui/clock-skew.ts";
import { isRunningStatus, labelsFor, nextTickMs, renderKey } from "../src/ui/present.ts";
import { createTicker, type TickerTimers } from "../src/ui/ticker.ts";
import { HOUR, MINUTE } from "../src/ttl-table.ts";
import type { CacheState } from "../src/types.ts";

function fakeTimers() {
  let now = 0;
  const intervals = new Map<number, { fn: () => void; ms: number }>();
  let nextId = 1;
  const timers: TickerTimers = {
    now: () => now,
    setInterval: (fn, ms) => {
      const id = nextId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval: (id) => void intervals.delete(id as number),
  };
  return {
    timers,
    intervals,
    advance(ms: number) {
      now += ms;
      for (const { fn } of [...intervals.values()]) fn();
    },
  };
}

test("ticker runs one interval at the shortest subscriber's cadence and stops when idle", () => {
  const fake = fakeTimers();
  const ticker = createTicker(fake.timers);
  assert.equal(ticker.intervalMs(), Infinity);

  let slowCalls = 0;
  let fastCalls = 0;
  const offSlow = ticker.subscribe({ listener: () => slowCalls++, intervalFor: () => 30_000 });
  assert.equal(ticker.intervalMs(), 30_000);
  let fastInterval = 1_000;
  const offFast = ticker.subscribe({ listener: () => fastCalls++, intervalFor: () => fastInterval });
  assert.equal(ticker.intervalMs(), 1_000);
  assert.equal(fake.intervals.size, 1);

  fake.advance(1_000);
  assert.equal(ticker.now(), 1_000);
  assert.equal(slowCalls, 1);
  assert.equal(fastCalls, 1);

  fastInterval = Infinity;
  ticker.reschedule();
  assert.equal(ticker.intervalMs(), 30_000);

  offFast();
  offSlow();
  assert.equal(ticker.intervalMs(), Infinity);
  assert.equal(fake.intervals.size, 0);
});

test("ticker never runs faster than 1 Hz and freshens a stale clock", () => {
  const fake = fakeTimers();
  const ticker = createTicker(fake.timers);
  let calls = 0;
  ticker.subscribe({ listener: () => calls++, intervalFor: () => 10 });
  assert.equal(ticker.intervalMs(), 1_000);
  fake.timers.now = () => 5_000;
  ticker.freshen();
  assert.equal(ticker.now(), 5_000);
  assert.equal(calls, 1);
  ticker.freshen();
  assert.equal(calls, 1);
});

test("a stopped ticker does not hand out a stale clock", () => {
  const fake = fakeTimers();
  const ticker = createTicker(fake.timers);
  fake.advance(10 * MINUTE);
  assert.equal(ticker.now(), 10 * MINUTE);
});

test("skew estimate takes the largest sample and ignores repeats and nonsense", () => {
  const skew = createSkewEstimator();
  assert.equal(skew.offsetMs(), 0);
  const fresh = { serverNow: 10_500 };
  skew.observe(fresh, 10_000);
  assert.equal(skew.offsetMs(), 500);
  // A row that sat in the cache for a minute gives a lower sample.
  skew.observe({ serverNow: 10_500 }, 70_000);
  assert.equal(skew.offsetMs(), 500);
  skew.observe(fresh, 0);
  assert.equal(skew.offsetMs(), 500);
  skew.observe({ serverNow: 1e15 }, 0);
  assert.equal(skew.offsetMs(), 500);
  skew.observe({ serverNow: 12_000 }, 10_000);
  assert.equal(skew.offsetMs(), 2_000);
});

const reported = { ttlMs: HOUR, source: "reported", estimated: false } as const;
const estimated = { ttlMs: 30 * MINUTE, source: "defaultTable", estimated: true, note: "Codex" } as const;
const state = (kind: CacheState["kind"], remainingMs: number | null, ttl: CacheState["ttl"] = reported): CacheState => ({
  kind,
  ttl,
  remainingMs,
  expiresAt: remainingMs === null ? null : 1_000 + remainingMs,
});

test("labels per state", () => {
  assert.deepEqual(labelsFor(state("warm", 42 * MINUTE)), {
    short: "42m",
    long: "42m left",
    aria: "Prompt cache: 42 minutes left",
    tone: "neutral",
  });
  assert.equal(labelsFor(state("warm", 25 * MINUTE, estimated))!.short, "~25m");
  assert.equal(labelsFor(state("warm", 25 * MINUTE, estimated))!.aria, "Prompt cache: about 25 minutes left");
  assert.equal(labelsFor(state("expiring", 192_000))!.short, "3:12");
  assert.equal(labelsFor(state("expiring", 192_000))!.aria, "Prompt cache: 3 minutes 12 seconds left");
  assert.equal(labelsFor(state("expiring", 192_000))!.tone, "warning");
  assert.equal(labelsFor(state("expired", -12 * MINUTE))!.long, "Expired 12m ago");
  assert.equal(labelsFor(state("active", null))!.long, "Cache active");
  assert.equal(labelsFor(state("reset", null))!.long, "Cache reset");
  assert.equal(labelsFor(state("none", null))!.short, "No cache");
  assert.equal(labelsFor(state("unknown", null)), null);
  assert.equal(labelsFor(state("hidden", null)), null);
});

test("render keys change only with the label, or only with the kind", () => {
  assert.equal(renderKey(state("warm", 42 * MINUTE + 30_000), "label"), renderKey(state("warm", 42 * MINUTE + 20_000), "label"));
  assert.notEqual(renderKey(state("warm", 42 * MINUTE), "label"), renderKey(state("warm", 41 * MINUTE), "label"));
  assert.equal(renderKey(state("warm", 42 * MINUTE), "kind"), renderKey(state("warm", 3 * MINUTE), "kind"));
});

test("next tick: 30 s far out, 1 s under 11 min, and no later than the warning edge", () => {
  // 1h TTL, 20% → warns at 12 min left.
  assert.equal(nextTickMs(state("warm", 40 * MINUTE), 20, 60), 30_000);
  assert.equal(nextTickMs(state("warm", 12 * MINUTE + 5_000), 20, 60), 5_000);
  assert.equal(nextTickMs(state("expiring", 10 * MINUTE), 20, 60), 1_000);
  assert.equal(nextTickMs(state("expired", -MINUTE), 20, 60), 30_000);
  assert.equal(nextTickMs(state("active", null), 20, 60), Infinity);
  assert.equal(nextTickMs(state("unknown", null), 20, 60), Infinity);
});

test("running statuses", () => {
  for (const status of ["active", "pending", "starting", "stopping"]) assert.equal(isRunningStatus(status), true);
  for (const status of ["idle", "error", null, undefined]) assert.equal(isRunningStatus(status), false);
});
