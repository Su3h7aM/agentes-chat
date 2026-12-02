import { type RefObject, useLayoutEffect, useRef } from "react";

/**
 * The newest value of something, for a handler or an effect that must read it without re-subscribing. The ref is
 * written once the render commits (a layout effect, so before any event or timer can read it), never during the
 * render itself: a render React replays or throws away leaves the ref as it was.
 */
export function useLatest<T>(value: T): RefObject<T> {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  });
  return ref;
}
