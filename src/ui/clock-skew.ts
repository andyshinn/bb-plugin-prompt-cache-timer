// Clock-skew correction from the server's `serverNow` (SPEC §5.4).
//
// Each `threadCache` row carries the server clock when it was produced. A
// sample `serverNow - clientNow` taken when the app first sees a row is the
// true offset minus how long the row sat in transit or in the query cache, so
// every sample is at most the true offset. The estimate is the largest sample
// seen. Samples beyond a day are ignored as nonsense.

const MAX_PLAUSIBLE_SKEW_MS = 24 * 60 * 60 * 1000;

export interface SkewEstimator {
  /** Record a row's `serverNow` the first time this row object is seen. */
  observe(row: { serverNow: number }, clientNow: number): void;
  /** Add to a client timestamp to get server time. */
  offsetMs(): number;
}

export function createSkewEstimator(): SkewEstimator {
  const seen = new WeakSet<object>();
  let best: number | null = null;
  return {
    observe(row, clientNow) {
      if (seen.has(row)) return;
      seen.add(row);
      if (typeof row.serverNow !== "number" || !Number.isFinite(row.serverNow)) return;
      const sample = row.serverNow - clientNow;
      if (Math.abs(sample) > MAX_PLAUSIBLE_SKEW_MS) return;
      if (best === null || sample > best) best = sample;
    },
    offsetMs: () => best ?? 0,
  };
}

export const appSkew: SkewEstimator = createSkewEstimator();
