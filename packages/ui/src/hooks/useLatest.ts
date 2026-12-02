import { type RefObject, useInsertionEffect } from "react";

/**
 * Keeps `ref.current` at the latest `value`, for what an effect, an observer or a handler reads without being rebuilt
 * on every render: `const latest = useRef(value); useLatest(latest, value);`. It is written in an insertion effect,
 * so it is fresh before any layout effect and any event runs, and the render itself stays pure (React may replay or
 * drop a render that never commits).
 */
export function useLatest<T>(ref: RefObject<T>, value: T): void {
  useInsertionEffect(() => {
    ref.current = value;
  });
}
