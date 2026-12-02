import { useLayoutEffect, useRef } from "react";

/**
 * A ref that always holds the last committed `value`, for a long-lived callback, timer or subscription that must read
 * the newest props without being set up again. It is written once the render commits (never during it, which React may
 * replay or discard), before any passive effect or event handler of that commit runs.
 */
export function useLatest<T>(value: T): { readonly current: T } {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  });
  return ref;
}
