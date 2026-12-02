import { type RefObject, useLayoutEffect, useRef } from "react";

/**
 * A ref that holds the last committed `value`, for listeners and timers that must call the newest callback without
 * re-subscribing. Written in a layout effect, not during render: a render React discards never leaks into it, and the
 * React Compiler can memoize the caller.
 */
export function useLatest<T>(value: T): RefObject<T> {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  });
  return ref;
}
