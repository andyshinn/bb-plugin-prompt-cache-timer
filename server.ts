// Server half (SPEC §5.4): folds thread events into per-thread cache
// snapshots, stores them in kv, and serves them over the keyed RPC.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { rpcContract, threadTag, ttlOverrideSchema, type ThreadCacheRow } from "./src/contract.ts";
import { readKeepWarmLog, withKeepWarm } from "./src/keep-warm.ts";
import { settingsDescriptors } from "./src/settings.ts";
import {
  foldEvents,
  SNAPSHOT_EVENT_TYPES,
  toPublicSnapshot,
  type StoredSnapshot,
  type ThreadEvent,
} from "./src/snapshot.ts";
import type { TtlOverride } from "./src/types.ts";

export { rpcContract };

const PAGE = 100;
/** Forward catch-up cap per sync; the next notification continues from lastSeq. */
const MAX_FORWARD_PAGES = 50;
const MAX_BACKFILL_PAGES = 5;
const CONCURRENCY = 8;
const METADATA_BATCH = 200;
const FAILURE_BACKOFF_MS = 60_000;
/** Delay before continuing a forward catch-up that hit MAX_FORWARD_PAGES. */
const CONTINUE_DELAY_MS = 1_000;
/** How often the keep-warm logs of threads on screen are looked at. */
const KEEP_WARM_POLL_MS = 30_000;
/** Background retries after failures before waiting for the next event or read. */
const MAX_RETRIES = 5;

const snapshotKey = (threadId: string) => `snap:${threadId}`;

/** Run `fn` over `items` with at most `limit` in flight. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}

const errMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define(settingsDescriptors);

  const types = [...SNAPSHOT_EVENT_TYPES] as [typeof SNAPSHOT_EVENT_TYPES[number], ...typeof SNAPSHOT_EVENT_TYPES[number][]];
  /** Tail of each thread's work chain; serializes reads and writes per thread. */
  const chains = new Map<string, Promise<unknown>>();
  /** Threads caught up at least once since this load (kv may be stale after downtime). */
  const synced = new Set<string>();
  /** Recent failures, so a sidebar full of broken ids doesn't hammer the SDK. */
  const failedAt = new Map<string, number>();
  /** Pending background re-syncs (failure retry or catch-up continuation). */
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const retryCounts = new Map<string, number>();
  let disposed = false;
  bb.onDispose(() => {
    disposed = true;
    for (const timer of retryTimers.values()) clearTimeout(timer);
    retryTimers.clear();
    clearInterval(keepWarmTimer);
  });

  /**
   * Re-sync a thread later without waiting for another event, so an idle
   * thread recovers from a failed or capped sync. Failure retries are
   * bounded by MAX_RETRIES; catch-up continuations always make progress.
   */
  function scheduleResync(threadId: string, delayMs: number, countsAsRetry: boolean): void {
    if (disposed || retryTimers.has(threadId)) return;
    const count = (retryCounts.get(threadId) ?? 0) + (countsAsRetry ? 1 : 0);
    if (count > MAX_RETRIES) {
      bb.log.warn(`sync ${threadId}: giving up background retries until the next event or read`);
      retryCounts.delete(threadId);
      return;
    }
    retryCounts.set(threadId, count);
    const timer = setTimeout(() => {
      retryTimers.delete(threadId);
      failedAt.delete(threadId);
      void sync(threadId, null);
    }, delayMs);
    timer.unref?.();
    retryTimers.set(threadId, timer);
  }

  function exclusive<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
    const prev = chains.get(threadId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => undefined);
    chains.set(threadId, tail);
    void tail.then(() => {
      if (chains.get(threadId) === tail) chains.delete(threadId);
    });
    return run;
  }

  const listEvents = (args: { threadId: string; order: "asc" | "desc"; afterSeq?: number; beforeSeq?: number }) =>
    bb.sdk.threads.events.list({ ...args, types, limit: PAGE }) as unknown as Promise<ThreadEvent[]>;

  async function providerIdOf(threadId: string): Promise<string | null> {
    const thread = await bb.sdk.threads.get({ threadId });
    return typeof thread.providerId === "string" ? thread.providerId : null;
  }

  /** Page backward to the latest usage event and the turn request before it. */
  async function backfill(threadId: string, providerId: string | null): Promise<StoredSnapshot> {
    const collected: ThreadEvent[] = [];
    let beforeSeq: number | undefined;
    let usageSeq: number | null = null;
    let done = false;
    for (let page = 0; page < MAX_BACKFILL_PAGES && !done; page++) {
      const rows = await listEvents({ threadId, order: "desc", beforeSeq });
      for (const row of rows) {
        collected.push(row);
        if (usageSeq === null && row.type === "thread/tokenUsage/updated") usageSeq = row.seq;
        else if (usageSeq !== null && row.type === "client/turn/requested" && row.seq < usageSeq) done = true;
      }
      if (rows.length < PAGE) break;
      beforeSeq = rows[rows.length - 1]!.seq;
    }
    return foldEvents(null, threadId, providerId ?? (await providerIdOf(threadId)), collected);
  }

  /** Bring one thread's snapshot up to date. Returns it, or null on failure. */
  function sync(threadId: string, providerId: string | null): Promise<StoredSnapshot | null> {
    return exclusive(threadId, async () => {
      if (disposed) return null;
      try {
        const stored = (await bb.storage.kv.get<StoredSnapshot>(snapshotKey(threadId))) ?? null;
        let next: StoredSnapshot;
        let caughtUp = true;
        if (!stored || typeof stored.lastSeq !== "number") {
          next = await backfill(threadId, providerId);
        } else {
          next = stored;
          caughtUp = false;
          for (let page = 0; page < MAX_FORWARD_PAGES; page++) {
            const rows = await listEvents({ threadId, order: "asc", afterSeq: next.lastSeq });
            if (rows.length === 0) {
              caughtUp = true;
              break;
            }
            next = foldEvents(next, threadId, providerId ?? stored.providerId, rows);
            if (rows.length < PAGE) {
              caughtUp = true;
              break;
            }
          }
          if (providerId && next.providerId !== providerId) next = { ...next, providerId };
        }
        if (!stored || JSON.stringify(stored) !== JSON.stringify(next)) {
          await bb.storage.kv.set(snapshotKey(threadId), next);
          bb.rpc.experimental_invalidate([threadTag(threadId)]);
        }
        failedAt.delete(threadId);
        if (caughtUp) {
          synced.add(threadId);
          retryCounts.delete(threadId);
        } else {
          // Hit the page cap: serve the partial fold, keep reads on the sync
          // path, and continue in the background.
          synced.delete(threadId);
          scheduleResync(threadId, CONTINUE_DELAY_MS, false);
        }
        return next;
      } catch (error) {
        // Drop `synced` so reads take the recovery path, and retry in the
        // background so an idle thread recovers without another event.
        synced.delete(threadId);
        failedAt.set(threadId, Date.now());
        bb.log.warn(`sync ${threadId} failed: ${errMessage(error)}`);
        scheduleResync(threadId, FAILURE_BACKOFF_MS, true);
        return null;
      }
    });
  }

  async function readSnapshot(threadId: string): Promise<StoredSnapshot | null> {
    if (synced.has(threadId)) {
      // Wait for any in-flight sync so the row reflects the latest fold.
      await (chains.get(threadId) ?? Promise.resolve());
      return (await bb.storage.kv.get<StoredSnapshot>(snapshotKey(threadId))) ?? null;
    }
    const failed = failedAt.get(threadId);
    if (failed !== undefined && Date.now() - failed < FAILURE_BACKOFF_MS) {
      return (await bb.storage.kv.get<StoredSnapshot>(snapshotKey(threadId)).catch(() => undefined)) ?? null;
    }
    return sync(threadId, null);
  }

  /** Session id per thread, forgotten on every thread event. */
  const sessions = new Map<string, string | null>();
  /** Last logged cache read per thread that was served to the app. */
  const warmReads = new Map<string, number | null>();

  async function sessionOf(threadId: string): Promise<string | null> {
    const known = sessions.get(threadId);
    if (known !== undefined) return known;
    const [row] = (await bb.sdk.threads.events.list({
      threadId, types: ["turn/completed"], order: "desc", limit: 1,
    })) as unknown as ThreadEvent[];
    const id = (row?.data as { providerThreadId?: unknown } | undefined)?.providerThreadId;
    const session = typeof id === "string" ? id : null;
    sessions.set(threadId, session);
    return session;
  }

  async function keptWarmAt(threadId: string): Promise<number | null> {
    const { keepWarmLogDir } = await settings.get();
    if (!keepWarmLogDir) return null;
    const session = await sessionOf(threadId);
    return session ? readKeepWarmLog(keepWarmLogDir, session) : null;
  }

  async function readWarmSnapshot(threadId: string): Promise<StoredSnapshot | null> {
    const snapshot = await readSnapshot(threadId);
    if (snapshot?.providerId !== "claude-code") return snapshot;
    const warmAt = await keptWarmAt(threadId).catch(() => null);
    warmReads.set(threadId, warmAt);
    return withKeepWarm(snapshot, warmAt);
  }

  // These requests raise no thread event, so look for them.
  const keepWarmTimer = setInterval(() => {
    void mapLimit([...warmReads], CONCURRENCY, async ([threadId, served]) => {
      const warmAt = await keptWarmAt(threadId).catch(() => served);
      if (disposed || warmAt === served) return;
      warmReads.set(threadId, warmAt);
      bb.rpc.experimental_invalidate([threadTag(threadId)]);
    });
  }, KEEP_WARM_POLL_MS);
  keepWarmTimer.unref?.();

  const parseOverride = (metadata: unknown): TtlOverride => {
    const value = metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>).ttlOverride : undefined;
    const parsed = ttlOverrideSchema.safeParse(value);
    return parsed.success ? parsed.data : "auto";
  };

  async function readOverrides(threadIds: readonly string[]): Promise<Map<string, TtlOverride>> {
    const out = new Map<string, TtlOverride>();
    for (let i = 0; i < threadIds.length; i += METADATA_BATCH) {
      const chunk = threadIds.slice(i, i + METADATA_BATCH);
      try {
        const { threads } = await bb.sdk.threads.experimental_listPluginMetadata({ threadIds: chunk });
        for (const row of threads) out.set(row.threadId, parseOverride(row.metadata));
      } catch (error) {
        bb.log.warn(`listPluginMetadata failed, reading one by one: ${errMessage(error)}`);
        await mapLimit(chunk, CONCURRENCY, async (threadId) => {
          try {
            out.set(threadId, parseOverride(await bb.sdk.threads.getPluginMetadata({ threadId })));
          } catch {
            // Unknown thread or transient error: "auto".
          }
        });
      }
    }
    return out;
  }

  bb.events.on("experimental_thread.events", ({ thread }) => {
    sessions.delete(thread.id);
    void sync(thread.id, thread.providerId ?? null);
  });

  bb.events.on("thread.deleted", ({ thread }) => {
    void exclusive(thread.id, async () => {
      synced.delete(thread.id);
      sessions.delete(thread.id);
      warmReads.delete(thread.id);
      failedAt.delete(thread.id);
      clearTimeout(retryTimers.get(thread.id));
      retryTimers.delete(thread.id);
      retryCounts.delete(thread.id);
      await bb.storage.kv.delete(snapshotKey(thread.id));
      bb.rpc.experimental_invalidate([threadTag(thread.id)]);
    }).catch((error) => bb.log.warn(`delete ${thread.id} failed: ${errMessage(error)}`));
  });

  bb.rpc.register(rpcContract, {
    async threadCache({ keys }) {
      const ids = [...new Set(keys)];
      const [snapshots, overrides] = await Promise.all([
        mapLimit(ids, CONCURRENCY, (id) => readWarmSnapshot(id).catch(() => null)),
        readOverrides(ids),
      ]);
      const serverNow = Date.now();
      const result: Record<string, ThreadCacheRow> = {};
      ids.forEach((key, i) => {
        const snapshot = snapshots[i] ?? null;
        result[key] = {
          snapshot: snapshot ? toPublicSnapshot(snapshot) : null,
          override: overrides.get(key) ?? "auto",
          serverNow,
        };
      });
      return result;
    },
    async setOverride({ threadId, override }) {
      const metadata = override === "auto"
        ? await bb.sdk.threads.updatePluginMetadata({ threadId, remove: ["ttlOverride"] })
        : await bb.sdk.threads.updatePluginMetadata({ threadId, set: { ttlOverride: override } });
      bb.rpc.experimental_invalidate([threadTag(threadId)]);
      return { override: parseOverride(metadata) };
    },
  });
}
