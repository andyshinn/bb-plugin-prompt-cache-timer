// One app-wide ticker for every countdown (SPEC §5.4). Each subscriber says
// how soon it next needs to re-check; the ticker runs one interval at the
// shortest of those, and stops when nobody needs one. Components read through
// `useSyncExternalStore` with a string snapshot, so a tick re-renders only the
// components whose formatted label changed.

export interface TickerSubscriber {
  listener(): void;
  /** ms until this subscriber next needs a tick; Infinity for never. */
  intervalFor(): number;
}

export interface TickerTimers {
  now(): number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface Ticker {
  /** The time of the last tick (or subscribe/refresh). */
  now(): number;
  subscribe(subscriber: TickerSubscriber): () => void;
  /** Re-read the subscribers' intervals, e.g. after new data changed one. */
  reschedule(): void;
  /** Tick now if `now()` is older than `maxAgeMs` (a component rendering with new data). */
  freshen(maxAgeMs?: number): void;
  /** The interval currently running; Infinity when stopped. For tests. */
  intervalMs(): number;
}

const defaultTimers: TickerTimers = {
  now: () => Date.now(),
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: (handle) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>),
};

export function createTicker(timers: TickerTimers = defaultTimers): Ticker {
  let now = timers.now();
  const subscribers = new Set<TickerSubscriber>();
  let handle: unknown = null;
  let runningMs = Infinity;

  function desiredMs(): number {
    let ms = Infinity;
    for (const subscriber of subscribers) {
      const next = subscriber.intervalFor();
      if (next < ms) ms = next;
    }
    // Never faster than 1 Hz, never a zero/negative interval.
    return Number.isFinite(ms) ? Math.max(1000, Math.round(ms)) : Infinity;
  }

  function schedule() {
    const ms = desiredMs();
    if (ms === runningMs) return;
    if (handle !== null) timers.clearInterval(handle);
    handle = null;
    runningMs = ms;
    if (Number.isFinite(ms)) handle = timers.setInterval(tick, ms);
  }

  function tick() {
    now = timers.now();
    for (const subscriber of [...subscribers]) subscriber.listener();
    schedule();
  }

  return {
    // A subscriber can mount while the ticker is stopped or between slow ticks.
    now: () => (timers.now() - now >= 1000 ? (now = timers.now()) : now),
    subscribe(subscriber) {
      subscribers.add(subscriber);
      schedule();
      return () => {
        subscribers.delete(subscriber);
        schedule();
      };
    },
    reschedule: schedule,
    freshen(maxAgeMs = 1000) {
      if (timers.now() - now >= maxAgeMs) tick();
    },
    intervalMs: () => runningMs,
  };
}

/** The ticker every surface shares. */
export const appTicker: Ticker = createTicker();
