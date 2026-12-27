import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import { lastCacheRead } from "../src/keep-warm.ts";

const HOUR = 3_600_000;
const line = (at: number, read: number, written: number) =>
  `${JSON.stringify({ timestamp: new Date(at).toISOString(), message: { usage: { cache_read_input_tokens: read, cache_creation_input_tokens: written } } })}\n`;

test("the newest request that read the cache counts; a miss and broken lines do not", () => {
  assert.equal(lastCacheRead(line(1000, 90, 1) + line(2000, 90, 1) + line(3000, 0, 90) + "{cut"), 2000);
  assert.equal(lastCacheRead(""), null);
});

async function setup(dir: string, extra: object[] = []) {
  const scope = { kind: "turn", turnId: "t1" };
  const last = { inputTokens: 5, cachedInputTokens: 1000, outputTokens: 10 };
  const events = [
    { seq: 1, createdAt: 1000, type: "turn/started", scope, data: {} },
    { seq: 2, createdAt: 2000, type: "thread/tokenUsage/updated", scope, data: { tokenUsage: { last, promptCacheTtlMs: HOUR } } },
    { seq: 3, createdAt: 3000, type: "turn/completed", scope, data: { providerThreadId: "session-1" } },
    ...extra,
  ] as { seq: number; type: string }[];
  const { bb, harness } = createFakePluginHost({
    settings: { keepWarmLogDir: dir },
    sdk: {
      threads: {
        get: async () => ({ id: "thr", providerId: "claude-code" }),
        experimental_listPluginMetadata: async () => ({ threads: [] }),
        events: {
          list: async (a: { types: string[]; order: string; afterSeq?: number; limit: number }) => {
            const rows = events.filter((e) => a.types.includes(e.type) && e.seq > (a.afterSeq ?? 0));
            return (a.order === "desc" ? rows.reverse() : rows).slice(0, a.limit);
          },
        },
      },
    } as never,
  });
  await plugin(bb);
  const anchor = async () =>
    ((await harness.callRpc("threadCache", { keys: ["thr"] })) as Record<string, { snapshot: { anchorAt: number } }>).thr!.snapshot.anchorAt;
  return { harness, anchor };
}

test("the countdown starts again from a logged cache read", async () => {
  const dir = await mkdtemp(join(tmpdir(), "keep-warm-"));
  const { harness, anchor } = await setup(dir);
  assert.equal(await anchor(), 1000);
  await writeFile(join(dir, "session-1.jsonl"), line(500_000, 90, 1));
  assert.equal(await anchor(), 500_000);
  await harness.lifecycle.dispose();
  await rm(dir, { recursive: true });
});

test("without the setting, or after a cleared context, the log changes nothing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "keep-warm-"));
  await writeFile(join(dir, "session-1.jsonl"), line(500_000, 90, 1));
  const off = await setup("");
  assert.equal(await off.anchor(), 1000);
  const cleared = await setup(dir, [{ seq: 4, createdAt: 600_000, type: "thread/context/cleared", data: {} }]);
  assert.equal(await cleared.anchor(), 1000);
  await off.harness.lifecycle.dispose();
  await cleared.harness.lifecycle.dispose();
  await rm(dir, { recursive: true });
});
