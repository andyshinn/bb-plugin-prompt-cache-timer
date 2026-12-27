// Cache reads that bb never sees. A tool that keeps an idle Claude Code session
// warm sends forked requests; they refresh the prompt cache but leave no thread
// event. Such a tool can log them to `<dir>/<session id>.jsonl`, one JSON object
// per line in Claude Code's transcript shape.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CacheSnapshot } from "./types.ts";

/** Time (ms) of the last logged request that read more of the cache than it wrote, or null. */
export function lastCacheRead(log: string): number | null {
  let latest: number | null = null;
  for (const line of log.split("\n")) {
    try {
      const row = JSON.parse(line);
      const usage = row.message.usage;
      const at = Date.parse(row.timestamp);
      if (usage.cache_read_input_tokens > (usage.cache_creation_input_tokens ?? 0) && at > (latest ?? 0)) latest = at;
    } catch {
      // Blank, cut off or foreign line.
    }
  }
  return latest;
}

export async function readKeepWarmLog(dir: string, sessionId: string): Promise<number | null> {
  if (!dir || !/^[\w-]+$/.test(sessionId)) return null;
  try {
    return lastCacheRead(await readFile(join(dir.replace(/^~(?=\/|$)/, homedir()), `${sessionId}.jsonl`), "utf8"));
  } catch {
    return null; // No log for this session.
  }
}

/** Count from the logged read when it is newer than the last turn and the context was not reset since. */
export function withKeepWarm<T extends CacheSnapshot>(snapshot: T, warmAt: number | null): T {
  if (warmAt === null || snapshot.resetAt !== null || snapshot.anchorAt === null || warmAt <= snapshot.anchorAt) return snapshot;
  return { ...snapshot, anchorAt: warmAt, anchorIsFallback: false };
}
