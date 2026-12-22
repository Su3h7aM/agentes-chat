/**
 * The list holds its place where the browser doesn't.
 *
 * Rows off screen are drawn late (`content-visibility: auto`), so one above what the person reads can change height
 * after they scrolled past where it will be. Browsers with scroll anchoring move the list by as much, so nothing on
 * screen shifts. Safari has none: there the list is moved by hand, by what `anchorShift` says.
 */

const centering = new WeakMap<HTMLElement, HTMLElement>();

/**
 * Rows outside the viewport can still have estimated heights. Lay out the list before the jump so
 * Chromium can anchor it, then center again after the next frame has drawn the surrounding rows.
 * A smooth scroll across skipped rows can stop at the old position, leaving the choices offscreen.
 * Only glide to a target already overlapping the viewport. A newer jump wins on the same list.
 */
export function centerChatItem(list: HTMLElement, item: HTMLElement, smooth = false) {
  void list.scrollHeight;
  centering.delete(list);
  if (smooth) {
    const view = list.getBoundingClientRect();
    const box = item.getBoundingClientRect();
    if (box.bottom > view.top && box.top < view.bottom) {
      item.scrollIntoView?.({ block: "center", behavior: "smooth" });
      return;
    }
  }
  item.scrollIntoView?.({ block: "center" });
  centering.set(list, item);
  // Layout follows the frame callbacks. Wait for a task after the frame, as the card can grow then.
  requestAnimationFrame(() =>
    setTimeout(() => {
      if (centering.get(list) !== item) return;
      centering.delete(list);
      if (list.contains(item)) item.scrollIntoView?.({ block: "center" });
    }, 0),
  );
}

/** A row whose height changed: its top now, in the list's content (0 = the content's top), and its height before and now. */
export interface RowResize {
  top: number;
  before: number;
  after: number;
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

/**
 * WebKit (Safari, the desktop app on macOS and Linux, iPhones) without Chromium in its user agent. Recent WebKit says it
 * supports `overflow-anchor`, and holds the place of a list at rest. While a scroll runs it doesn't: the glide goes on
 * from where it was, a frame later, and what landed above pushes what the person reads down. Its word is not taken.
 */
const isWebKit = () =>
  typeof navigator !== "undefined" &&
  /AppleWebKit/.test(navigator.userAgent) &&
  !/Chrome|Chromium|CriOS|Edg|OPR|HappyDOM/.test(navigator.userAgent);

/** WebKitGTK, the desktop app on Linux: a scroll of any kind stops at a write, not a touch's alone (`listMover`). */
const isWebKitGTK = () => isWebKit() && /Linux/.test(navigator.userAgent);

/** The browser keeps the list's place itself (scroll anchoring). */
export const anchorsScroll = () =>
  !isWebKit() &&
  typeof CSS !== "undefined" &&
  typeof CSS.supports === "function" &&
  CSS.supports("overflow-anchor", "auto");

const newest = new WeakMap<HTMLElement, Element[]>();

/**
 * The newest three messages keep their real heights even before scrolling to them (layout.css).
 * Counting from the end in CSS made a single append invalidate every older row. Walk back only
 * to the third message, skipping dividers and other controls, and write only the changed edges.
 */
export function markNewest(list: HTMLElement) {
  const next: Element[] = [];
  for (let row = list.lastElementChild; row && next.length < 3; row = row.previousElementSibling) {
    if (row.classList.contains("ac-msg")) next.push(row);
  }
  const before = newest.get(list) ?? [];
  for (const row of before) if (!next.includes(row)) row.removeAttribute("data-newest");
  for (const row of next) if (!before.includes(row)) row.setAttribute("data-newest", "");
  newest.set(list, next);
}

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
    if ((e as ContentVisibilityAutoStateChangeEvent).skipped) return;
    const row = e.target as HTMLElement;
    // A row can cross the viewport many times. Rewriting the same attribute still invalidates styles in WebKit.
    if (row.dataset.sized === undefined) row.dataset.sized = "";
  };
  list.dataset.anchorDrawn = "";
  // Captured: the event doesn't bubble.
  list.addEventListener("contentvisibilityautostatechange", drawn, true);
  return () => list.removeEventListener("contentvisibilityautostatechange", drawn, true);
}

/**
 * Whether the browser has a row on screen to keep the list's place by: one it may anchor to (`overflow-anchor`,
 * layout.css). Rows that just came on screen aren't marked drawn yet (`markDrawn`): rows landing above them then push
 * what is read down, the browser holding nothing. Read after the landing's layout.
 */
export function anchorOnScreen(list: HTMLElement) {
  const box = list.getBoundingClientRect();
  for (const row of list.children) {
    const r = row.getBoundingClientRect();
    if (r.bottom <= box.top) continue;
    if (r.top >= box.bottom) break;
    if (getComputedStyle(row).overflowAnchor !== "none") return true;
  }
  return false;
}

/** Where `row` stands in `list`'s content (0 = its top): what scrolling never changes, nor a held shift. */
export const topInList = (list: HTMLElement, row: HTMLElement) =>
  row.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop + (movers.get(list)?.held ?? 0);

/**
 * What stands at height `y` of the window, as deep in its row as it goes: a paragraph, a table's row, a card. A row
 * taller than the screen can grow anywhere in it, and this tells growth above the line from growth under it. Parts laid
 * over others (a row's actions, its face) are not on the line.
 */
export function partAt(list: HTMLElement, y: number): HTMLElement | null {
  const rows = list.children;
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((rows[middle] as HTMLElement).getBoundingClientRect().bottom > y) high = middle;
    else low = middle + 1;
  }
  let part = (rows[low] as HTMLElement | undefined) ?? null;
  for (let at = part; at; ) {
    let next: HTMLElement | null = null;
    for (const child of at.children) {
      if (!(child instanceof HTMLElement)) continue;
      const box = child.getBoundingClientRect();
      if (box.height === 0 || box.bottom <= y) continue;
      const { position } = getComputedStyle(child);
      if (position === "absolute" || position === "sticky") continue;
      next = child;
      break;
    }
    if (next) part = next;
    at = next;
  }
  return part;
}

/** How long after a touch scroll's last scroll event its momentum is taken to be over. */
export const SCROLL_QUIET_MS = 100;
/** How long with no wheel nor scroll before the list is taken to rest (WebKitGTK): longer than between two notches. */
export const REST_MS = 300;
/** With this many screens still to scroll above, nothing presses: a longer rest, past the pause between two flicks. */
const ROOM_SCREENS = 2;
export const LONG_REST_MS = 1500;

export interface ListMover {
  /** Scrolls the list by `dy` (down when positive), now or once a touch scroll is quiet. */
  by(dy: number): void;
  /** What `by` still holds back: the list reads as scrolled this much further than its `scrollTop`. */
  readonly held: number;
  /** All it was moved by since the list mounted. */
  readonly moved: number;
}

interface MoverEnv {
  now(): number;
  later(run: () => void, ms: number): unknown;
  anchorsScroll(): boolean;
  /** Every shift waits for the list to rest, whatever scrolls it (WebKitGTK). */
  waitsForRest?(): boolean;
  frame?(run: () => void): unknown;
}

const browserEnv: MoverEnv = {
  now: () => performance.now(),
  later: (run, ms) => setTimeout(run, ms),
  anchorsScroll,
  waitsForRest: isWebKitGTK,
  frame: (run) => requestAnimationFrame(run),
};
const movers = new WeakMap<HTMLElement, ListMover>();

/**
 * Moves a list by hand without stopping the person's scroll. On iOS, writing `scrollTop` while a finger drags the
 * list or its momentum runs stops it dead: the list stutters. Meanwhile the shift is held as a `translate` on its rows
 * (`--anchor-held` under `data-anchor-held`, layout.css), which moves what is on screen just as far, and handed to
 * `scrollTop` once no finger is down and no scroll came for `SCROLL_QUIET_MS`. Wheels, trackpads and keys move it at
 * once, and so does every touch where the browser anchors scroll itself.
 *
 * On WebKitGTK every shift is held, and only handed over at rest, or at the list's very top, where the rows held above
 * can't be reached. There the scroll runs apart from the page, and a write lands before what it uncovers is painted:
 * the whole list went blank for as long as that took (measured: 1 to 14 frames as older messages landed), the glide
 * stopped, and a write made as it ran could be lost. Held rows keep their place in what is already painted. For the
 * hand-over the list stops scrolling apart (`data-anchor-landing`), which takes its new place and its paint together,
 * and still takes the wheel: a list that can't scroll for a moment gives WebKit's whole stroke of it to nobody.
 *
 * One per list: its touch listeners go on with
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
  let moved = 0;
  // The scrollbar is held (WebKitGTK): a list that stops scrolling, even for a frame, takes it from the pointer.
  let dragging = false;
  const rests = !env.anchorsScroll() && env.waitsForRest?.() === true;
  const frame = env.frame ?? ((run: () => void) => env.later(run, 16));
  // The hand-over under way: which one, as a new shift can start another before the last let the list scroll again.
  let landing = 0;
  const land = () => {
    const mine = ++landing;
    list.dataset.anchorLanding = "";
    const done = () => {
      if (mine === landing) delete list.dataset.anchorLanding;
    };
    frame(() => {
      // The person scrolls again already: it waits for the next rest.
      if (!outOfRoom() && env.now() - lastMove < REST_MS) {
        done();
        settleSoon();
        return;
      }
      // Whole pixels, as scrollTop takes them: the rest stays held, or every word would move by it.
      const dy = Math.round(held);
      held -= dy;
      paint();
      list.scrollTop += dy;
      frame(() => frame(done));
    });
  };
  const paint = () => {
    if (rests) {
      // Its margin alone, on what stands first: a variable on the list would restyle every message in it.
      const first = (list.querySelector(":scope > .channel__spacer") ?? list.firstElementChild) as HTMLElement | null;
      if (first) first.style.marginTop = held === 0 ? "" : `${-held}px`;
      return;
    }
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
    if (fingers || dragging) return;
    const roomy = list.scrollTop > ROOM_SCREENS * list.clientHeight;
    const wait = lastMove + (rests ? (roomy ? LONG_REST_MS : REST_MS) : SCROLL_QUIET_MS) - env.now();
    if (wait > 0) {
      waiting = true;
      env.later(settle, wait);
      return;
    }
    touchScroll = false;
    if (rests ? Math.abs(held) < 1 : held === 0) return;
    if (rests) return land();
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
  // No room left to go on holding: at the very top, the rows held above can't be scrolled to, and rows that shrank left
  // as much empty above the first, never to come on screen.
  const outOfRoom = () => (held >= 1 ? list.scrollTop <= 0 : held <= -1 && list.scrollTop <= list.clientHeight - held);
  const makeRoom = () => {
    if (!dragging && outOfRoom() && list.dataset.anchorLanding === undefined) land();
  };
  if (rests) {
    const grab = (e: Event) => {
      if (e.target === list) dragging = true;
    };
    // WebKit doesn't always say the scrollbar was let go: the next move with no button down does.
    const release = (e: Event) => {
      if (!dragging || (e.type === "pointermove" && (e as PointerEvent).buttons !== 0)) return;
      dragging = false;
      lastMove = env.now();
      settleSoon();
    };
    list.addEventListener("pointerdown", grab, { passive: true });
    for (const type of ["pointerup", "pointermove", "wheel"])
      list.ownerDocument?.addEventListener(type, release, { passive: true, capture: true });
    for (const type of ["scroll", "wheel"])
      list.addEventListener(
        type,
        () => {
          lastMove = env.now();
          makeRoom();
        },
        { passive: true },
      );
  }
  const mover: ListMover = {
    by(dy) {
      if (dy === 0) return;
      moved += dy;
      if (rests) {
        held += dy;
        paint();
        makeRoom();
        settleSoon();
        return;
      }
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
    get moved() {
      return moved;
    },
  };
  movers.set(list, mover);
  return mover;
}
