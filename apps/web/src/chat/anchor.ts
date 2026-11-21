/**
 * The list holds its place where the browser doesn't.
 *
 * Rows off screen are drawn late (`content-visibility: auto`), so one above what the person reads can change height
 * after they scrolled past where it will be. Browsers with scroll anchoring move the list by as much, so nothing on
 * screen shifts. Where native anchoring is unavailable or unreliable, `anchorShift` moves the list, and the rows about to
 * come into view are drawn ahead (`draw-ahead.ts`): one skipped at its placeholder grows only after the frame's observers
 * ran, too late for `anchorShift` to hold that frame.
 */

/** A row whose height changed: its top now, in the list's content (0 = the content's top), and its height before and now. */
export interface RowResize {
  top: number;
  before: number;
  after: number;
}

export interface VisibleAnchor {
  row: Element;
  top: number;
}

export interface RestoredAnchor {
  row: Element;
  contentTop: number;
}

export interface SettleAnchorOptions {
  frame?: (callback: FrameRequestCallback) => number;
}

/** After layout settles: two frames in the same place end the correction. */
const SETTLE_STABLE_FRAMES = 2;
/** A page reveal is short; a reply that keeps moving the end has its own follow logic. */
const SETTLE_MAX_FRAMES = 60;

export function visibleAnchor(list: HTMLElement): VisibleAnchor | null {
  const box = list.getBoundingClientRect();
  let first: VisibleAnchor | null = null;
  for (const row of list.children) {
    if (row.classList.contains("channel__spacer")) continue;
    const rect = row.getBoundingClientRect();
    if (rect.bottom <= box.top || rect.top >= box.bottom) continue;
    const anchor = { row, top: rect.top - box.top };
    if (row.classList.contains("ac-msg")) return anchor;
    first ??= anchor;
  }
  return first;
}

export function restoreAnchorPosition(list: HTMLElement, anchor: VisibleAnchor): RestoredAnchor | null {
  if (!list.contains(anchor.row)) return null;
  const top = anchor.row.getBoundingClientRect().top - list.getBoundingClientRect().top;
  const scrollTop = list.scrollTop;
  if (top !== anchor.top) list.scrollTop = scrollTop + top - anchor.top;
  return { row: anchor.row, contentTop: top + scrollTop };
}

/**
 * Keeps a visible row where it was after layout moves the list under it. Runs for at most 60 frames, ends once
 * the row holds for two frames, and stops at once when the caller says the person took over.
 */
export function settleAnchor(
  list: HTMLElement,
  anchor: VisibleAnchor,
  write: (top: number) => void,
  { frame = requestAnimationFrame }: SettleAnchorOptions = {},
): () => void {
  let stopped = false;
  let stable = 0;
  let frames = 0;
  const stop = () => {
    stopped = true;
  };
  const reconcile = () => {
    if (stopped || !list.contains(anchor.row)) return;
    if (++frames > SETTLE_MAX_FRAMES) return;
    const top = anchor.row.getBoundingClientRect().top - list.getBoundingClientRect().top;
    if (Math.abs(top - anchor.top) <= 1) {
      stable += 1;
      if (stable >= SETTLE_STABLE_FRAMES) return;
    } else {
      stable = 0;
      write(list.scrollTop + top - anchor.top);
    }
    frame(reconcile);
  };
  frame(reconcile);
  return stop;
}

/**
 * How far to scroll so what is on screen stays where it was: the growth of every row that ended above the list's
 * top edge before it changed. A row crossing that edge, or below it, is what the person looks at: it grows in place.
 * `rows` in any order, each `top` as laid out after all of them changed.
 */
export function anchorShift(rows: readonly RowResize[], scrollTop: number): number {
  let shift = 0;
  for (const row of [...rows].sort((a, b) => a.top - b.top)) {
    // Where it ended before any of this: its top now, less what the rows above it grew by.
    const endedAt = row.top - shift + row.before;
    if (endedAt <= scrollTop) shift += row.after - row.before;
  }
  return shift;
}

/** The browser keeps the list's place itself (scroll anchoring). */
export const anchorsScroll = () =>
  typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("overflow-anchor", "auto");

/**
 * Scroll anchoring keeps the first row on screen where it is. A row the browser never drew stands at its placeholder's
 * height (layout.css) and, once drawn, grows down from its top: as the anchor, it pushes what the person reads down by
 * as much. A list moved by hand brings such rows on screen: an older page landing at its very top, where Chromium
 * doesn't anchor. Marks each row once drawn (`data-sized`), and the list (`data-anchor-drawn`) never anchors on a row
 * skipped and not drawn since; a browser that never says which rows it drew, on any row. Returns the cleanup.
 */
export function markDrawn(list: HTMLElement) {
  if (typeof ContentVisibilityAutoStateChangeEvent === "undefined") return undefined;
  const drawn = (e: Event) => {
    if (!(e as ContentVisibilityAutoStateChangeEvent).skipped) (e.target as HTMLElement).dataset.sized = "";
  };
  list.dataset.anchorDrawn = "";
  // Captured: the event doesn't bubble.
  list.addEventListener("contentvisibilityautostatechange", drawn, true);
  return () => list.removeEventListener("contentvisibilityautostatechange", drawn, true);
}

/** Where `row` stands in `list`'s content (0 = its top): what scrolling never changes, nor a held shift. */
export const topInList = (list: HTMLElement, row: HTMLElement) =>
  row.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop + (movers.get(list)?.held ?? 0);

/** How long after a touch scroll's last scroll event its momentum is taken to be over. */
export const SCROLL_QUIET_MS = 100;

export interface ListMover {
  /** Scrolls the list by `dy` (down when positive), now or once a touch scroll is quiet. */
  by(dy: number): void;
  /** What `by` still holds back: the list reads as scrolled this much further than its `scrollTop`. */
  readonly held: number;
}

interface MoverEnv {
  now(): number;
  later(run: () => void, ms: number): unknown;
  anchorsScroll(): boolean;
}

const browserEnv: MoverEnv = { now: () => performance.now(), later: (run, ms) => setTimeout(run, ms), anchorsScroll };
const movers = new WeakMap<HTMLElement, ListMover>();

/**
 * Moves a list by hand without stopping the person's scroll. On iOS, writing `scrollTop` while a finger drags the
 * list or its momentum runs stops it dead: the list stutters. Meanwhile the shift is held as a `translate` on its rows
 * (`--anchor-held` under `data-anchor-held`, layout.css), which moves what is on screen just as far, and handed to
 * `scrollTop` once no finger is down and no scroll came for `SCROLL_QUIET_MS`. Wheels, trackpads and keys move it at
 * once, and so does every touch where the browser anchors scroll itself. One per list: its touch listeners go on with
 * the first call, so call it as the list mounts.
 */
export function listMover(list: HTMLElement, env: MoverEnv = browserEnv): ListMover {
  const known = movers.get(list);
  if (known) return known;
  // A finger is down, or the scroll it started still runs.
  let touchScroll = false;
  let fingers = false;
  let lastMove = 0;
  let waiting = false;
  let held = 0;
  const paint = () => {
    if (held === 0) {
      delete list.dataset.anchorHeld;
      list.style.removeProperty("--anchor-held");
    } else {
      list.dataset.anchorHeld = "";
      list.style.setProperty("--anchor-held", `${-held}px`);
    }
  };
  const settle = () => {
    waiting = false;
    if (fingers) return;
    const wait = lastMove + SCROLL_QUIET_MS - env.now();
    if (wait > 0) {
      waiting = true;
      env.later(settle, wait);
      return;
    }
    touchScroll = false;
    if (held === 0) return;
    // In one go with the translate, which goes first: scrollTop is clamped to the extent the rows span untranslated.
    const dy = held;
    held = 0;
    paint();
    list.scrollTop += dy;
  };
  const settleSoon = () => {
    if (waiting) return;
    waiting = true;
    env.later(settle, SCROLL_QUIET_MS);
  };
  const lift = (e: Event) => {
    fingers = ((e as TouchEvent).touches?.length ?? 0) > 0;
    lastMove = env.now();
    if (!fingers) settleSoon();
  };
  // With scroll anchoring (Chromium, Firefox) a write doesn't stop a fling, and a translate changing on the rows would
  // suppress the browser's own adjustment in that frame: moved at once there, as ever.
  if (!env.anchorsScroll()) {
    list.addEventListener(
      "touchstart",
      () => {
        fingers = true;
        touchScroll = true;
      },
      { passive: true },
    );
    list.addEventListener("touchend", lift, { passive: true });
    list.addEventListener("touchcancel", lift, { passive: true });
    list.addEventListener(
      "scroll",
      () => {
        if (touchScroll) lastMove = env.now();
      },
      { passive: true },
    );
  }
  const mover: ListMover = {
    by(dy) {
      if (dy === 0) return;
      if (!touchScroll) {
        list.scrollTop += dy;
        return;
      }
      held += dy;
      paint();
    },
    get held() {
      return held;
    },
  };
  movers.set(list, mover);
  return mover;
}
