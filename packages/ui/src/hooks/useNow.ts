import { useEffect, useState } from "react";

type SharedTicker = {
  listeners: Set<() => void>;
  intervalId: ReturnType<typeof setInterval>;
};

const tickers = new Map<number, SharedTicker>();

/**
 * One `setInterval` per distinct interval, shared by every subscriber. All same-cadence consumers tick in a single
 * timer callback, so React batches their state updates into one render pass instead of N unaligned passes.
 */
function subscribeToSharedTick(intervalMs: number, listener: () => void): () => void {
  let ticker = tickers.get(intervalMs);
  if (!ticker) {
    const created: SharedTicker = {
      listeners: new Set(),
      intervalId: setInterval(() => {
        for (const tick of created.listeners) tick();
      }, intervalMs),
    };
    tickers.set(intervalMs, created);
    ticker = created;
  }
  ticker.listeners.add(listener);

  return () => {
    ticker.listeners.delete(listener);
    if (ticker.listeners.size === 0) {
      clearInterval(ticker.intervalId);
      tickers.delete(intervalMs);
    }
  };
}

/**
 * The time now, moving on every `every` ms (a countdown, the minutes a request has left); `false`: still. A
 * function picks the pace from the time it last read (a countdown repaints faster near its end). While the page is
 * hidden it doesn't move (nothing would be drawn), and it reads the time again once the page shows.
 */
export function useNow(every: number | false | ((now: number) => number | false)) {
  const [now, setNow] = useState(() => Date.now());
  const ms = typeof every === "function" ? every(now) : every;
  useEffect(() => {
    if (ms === false) return;
    const tick = () => setNow(Date.now());
    let stop: (() => void) | undefined;
    // No timer while the page is hidden; the time is read again as it shows.
    const sync = () => {
      if (document.hidden) {
        stop?.();
        stop = undefined;
        return;
      }
      tick();
      stop ??= subscribeToSharedTick(ms, tick);
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      stop?.();
      document.removeEventListener("visibilitychange", sync);
    };
  }, [ms]);
  return now;
}
