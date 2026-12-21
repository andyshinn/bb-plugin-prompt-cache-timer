// Shared data layer for every surface (SPEC §5.4): one keyed RPC read of
// per-thread rows, the app-wide ticker, clock-skew correction, settings, and
// `deriveState`.
import {
  experimental_useRpcKeyedQuery,
  experimental_useRpcMutation,
  experimental_useThread,
  useSettings,
} from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { deriveState } from "../cache-state.ts";
import { rpcContract, type ThreadCacheRow } from "../contract.ts";
import { readSettings } from "../settings.ts";
import { parseTtlTable } from "../ttl-table.ts";
import type { CacheState, TimerSettings, TtlOverride, TtlTableRow } from "../types.ts";
import { appSkew, type SkewEstimator } from "./clock-skew.ts";
import { isRunningStatus, nextTickMs, renderKey } from "./present.ts";
import { appTicker, type Ticker } from "./ticker.ts";

export type ThreadCacheRows = Record<string, ThreadCacheRow>;

export interface TimerConfig {
  settings: TimerSettings;
  userTable: readonly TtlTableRow[];
}

/** Settings parsed once per change of the raw values. */
export function useTimerConfig(): TimerConfig {
  const { values } = useSettings();
  return useMemo(() => {
    const settings = readSettings(values as Record<string, unknown> | undefined);
    const parsed = parseTtlTable(settings.ttlTable);
    return { settings, userTable: parsed.ok ? parsed.rows : [] };
  }, [values]);
}

const EMPTY_ROWS: ThreadCacheRows = {};

/** One keyed read for any number of threads; rows batch across hooks in a render. */
export function useThreadCache(threadIds: readonly string[]): ThreadCacheRows {
  const keys = useMemo(() => [...new Set(threadIds.filter((id) => id.length > 0))], [threadIds]);
  const query = experimental_useRpcKeyedQuery({
    contract: rpcContract,
    method: "threadCache",
    keys,
    enabled: keys.length > 0,
  });
  const rows = query.data ?? EMPTY_ROWS;
  const now = Date.now();
  for (const row of Object.values(rows)) appSkew.observe(row, now);
  return rows;
}

/** Writes the per-thread override, updating loaded rows optimistically. */
export function useSetOverride(): (threadId: string, override: TtlOverride) => Promise<void> {
  const mutation = experimental_useRpcMutation({
    contract: rpcContract,
    method: "setOverride",
    optimistic(input, cache) {
      cache.updateKey("threadCache", input.threadId, (row) => (row ? { ...row, override: input.override } : row));
    },
  });
  const mutate = mutation.mutate;
  return useCallback(
    async (threadId, override) => {
      await mutate({ threadId, override });
    },
    [mutate],
  );
}

export interface LiveCacheInput {
  row: ThreadCacheRow | undefined;
  isRunning: boolean;
  config: TimerConfig;
}

export interface LiveCacheOptions {
  /** "kind" re-renders only on state changes (for visibility hooks). */
  granularity?: "label" | "kind";
  ticker?: Ticker;
  skew?: SkewEstimator;
}

export function computeState(input: LiveCacheInput, serverNow: number): CacheState {
  return deriveState({
    snapshot: input.row?.snapshot ?? null,
    isRunning: input.isRunning,
    override: input.row?.override ?? "auto",
    userTable: input.config.userTable,
    settings: input.config.settings,
    now: serverNow,
  });
}

/**
 * The live state for one row, re-rendering only when its label (or kind)
 * changes. All countdowns share one ticker.
 */
export function useLiveCacheState(input: LiveCacheInput, options: LiveCacheOptions = {}): CacheState {
  const ticker = options.ticker ?? appTicker;
  const skew = options.skew ?? appSkew;
  const granularity = options.granularity ?? "label";
  const inputRef = useRef(input);
  inputRef.current = input;

  const stateAt = useCallback(
    (clientNow: number) => computeState(inputRef.current, clientNow + skew.offsetMs()),
    [skew],
  );
  const subscribe = useCallback(
    (listener: () => void) =>
      ticker.subscribe({
        listener,
        intervalFor: () => {
          const { warnPercent, warnMinSeconds } = inputRef.current.config.settings;
          return nextTickMs(stateAt(ticker.now()), warnPercent, warnMinSeconds);
        },
      }),
    [ticker, stateAt],
  );
  const getSnapshot = () => renderKey(stateAt(ticker.now()), granularity);
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  // New data can change how soon this row needs a tick, and the ticker's
  // clock may be stale while it was stopped.
  useEffect(() => {
    ticker.freshen();
    ticker.reschedule();
  }, [ticker, input.row, input.isRunning, input.config]);

  return stateAt(ticker.now());
}

export interface ThreadCacheView {
  state: CacheState;
  row: ThreadCacheRow | undefined;
  config: TimerConfig;
}

/** Everything a single-thread surface needs: row, thread status, settings, live state. */
export function useCacheState(threadId: string, options: LiveCacheOptions = {}): ThreadCacheView {
  const ids = useMemo(() => [threadId], [threadId]);
  const rows = useThreadCache(ids);
  const thread = experimental_useThread(threadId);
  const config = useTimerConfig();
  const row = rows[threadId];
  const isRunning = isRunningStatus(thread.thread?.status);
  const state = useLiveCacheState({ row, isRunning, config }, options);
  return { state, row, config };
}

/** Server-to-client offset for showing server timestamps on the local clock. */
export function useSkewOffset(): number {
  return appSkew.offsetMs();
}
