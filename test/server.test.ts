// Server sync recovery: failed syncs and capped catch-ups must not leave a
// thread stuck on a stale snapshot (cross-review findings 2 and 3).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import type { ThreadEvent } from "../src/snapshot.ts";

const THREAD = "thr_test";
const turn = { kind: "turn", turnId: "t1" };
const usage = (seq: number, createdAt: number, ttl: number): ThreadEvent => ({
  seq,
  createdAt,
  type: "thread/tokenUsage/updated",
  scope: turn,
  data: {
    tokenUsage: {
      last: { inputTokens: 5, cachedInputTokens: 1000, cacheReadInputTokens: 900, cacheWriteInputTokens: 100, outputTokens: 10 },
      promptCacheTtlMs: ttl,
    },
  },
});
const started = (seq: number, createdAt: number): ThreadEvent => ({ seq, createdAt, type: "turn/started", scope: turn, data: {} });

type ListArgs = { threadId: string; order: "asc" | "desc"; afterSeq?: number; beforeSeq?: number; limit?: number };

function page(events: ThreadEvent[], args: ListArgs): ThreadEvent[] {
  const limit = args.limit ?? 100;
  if (args.order === "desc") {
    return events.filter((e) => args.beforeSeq === undefined || e.seq < args.beforeSeq).sort((a, b) => b.seq - a.seq).slice(0, limit);
  }
  return events.filter((e) => args.afterSeq === undefined || e.seq > args.afterSeq).sort((a, b) => a.seq - b.seq).slice(0, limit);
}

async function setup(events: ThreadEvent[], list?: (args: ListArgs) => Promise<ThreadEvent[]>) {
  const { bb, harness } = createFakePluginHost({
    sdk: {
      threads: {
        get: async () => ({ id: THREAD, providerId: "claude-code" }),
        experimental_listPluginMetadata: async () => ({ threads: [] }),
        events: { list: list ?? (async (args: ListArgs) => page(events, args)) },
      },
    } as never,
  });
  await plugin(bb);
  const read = async () =>
    ((await harness.callRpc("threadCache", { keys: [THREAD] })) as Record<string, { snapshot: { reportedTtlMs: number | null; lastSeq: number } | null }>)[THREAD]!;
  return { bb, harness, read };
}

test("a failed incremental sync recovers in the background instead of serving the stale snapshot", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const events: ThreadEvent[] = [started(1, 1000), usage(2, 2000, 300_000)];
  let fail = false;
  const { harness, read } = await setup(events, async (args) => {
    if (fail) throw new Error("transient");
    return page(events, args);
  });
  assert.equal((await read()).snapshot?.reportedTtlMs, 300_000);

  // A new turn lands while events.list is failing; the thread then goes idle.
  events.push(started(3, 3000), usage(4, 4000, 3_600_000));
  fail = true;
  await harness.emitThreadEvent("experimental_thread.events", { thread: { id: THREAD, providerId: "claude-code" }, sequence: 4 } as never);
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  fail = false;

  // Inside the backoff window the stored row is served.
  assert.equal((await read()).snapshot?.reportedTtlMs, 300_000);
  // The background retry fires after the backoff with no new event.
  t.mock.timers.tick(60_000);
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await read()).snapshot?.reportedTtlMs, 3_600_000);
  await harness.lifecycle.dispose();
});

test("a sync that hits the forward page cap keeps catching up in the background", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const events: ThreadEvent[] = [started(1, 1000), usage(2, 2000, 300_000)];
  const { harness, read } = await setup(events);
  assert.equal((await read()).snapshot?.lastSeq, 2);

  // 50 pages × 100 events of noise, then the real usage event.
  for (let seq = 3; seq < 3 + 50 * 100; seq++) events.push(started(seq, 3000 + seq));
  const lastSeq = 3 + 50 * 100;
  events.push(usage(lastSeq, 10_000_000, 3_600_000));

  await harness.emitThreadEvent("experimental_thread.events", { thread: { id: THREAD, providerId: "claude-code" }, sequence: lastSeq } as never);
  // Let the capped sync finish, then fire the continuation timer.
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(1_000);
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));

  const row = await read();
  assert.equal(row.snapshot?.lastSeq, lastSeq);
  assert.equal(row.snapshot?.reportedTtlMs, 3_600_000);
  await harness.lifecycle.dispose();
});

test("cacheState tells other plugins the state of an idle thread as time passes", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 2_000 });
  const { harness } = await setup([started(1, 1000), usage(2, 2000, 300_000)]);
  const state = async () => ((await harness.callRpc("cacheState", { keys: [THREAD, THREAD] })) as Record<string, string>)[THREAD];
  assert.equal(await state(), "warm");
  t.mock.timers.setTime(1000 + 300_000 - 30_000);
  assert.equal(await state(), "expiring");
  t.mock.timers.setTime(1000 + 300_001);
  assert.equal(await state(), "expired");
  await harness.lifecycle.dispose();
});
