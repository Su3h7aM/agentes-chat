import { useState } from "react";

/**
 * Runs `onChange` while rendering, the first time `value` differs from what it was: a dialog that starts over each
 * time it opens, a form that takes a new record. The state it sets is the component's own, so React draws again at
 * once, before anything reaches the screen (no effect, no extra paint with the old state). `before` is the value taken
 * as the one before the first render, so a `value` that already differs on mount counts as a change. `onChange`
 * only reads props and sets state: anything else (a timer, the storage, a request) belongs in an effect.
 */
export function useWhenChanged<T>(value: T, before: T, onChange: (value: T) => void) {
  const [seen, setSeen] = useState(before);
  if (!Object.is(seen, value)) {
    setSeen(value);
    onChange(value);
  }
}

/**
 * `value` while it is there, else the last one it had: what a dialog keeps drawing while it closes. `value` must keep
 * its identity between renders (state, a string), or it would redraw without end.
 */
export function useKept<T>(value: T | null): T | null {
  const [kept, setKept] = useState<T | null>(value);
  if (value !== null && value !== kept) setKept(value);
  return value ?? kept;
}
