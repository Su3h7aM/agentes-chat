import {
  type CSSProperties,
  createContext,
  type HTMLAttributes,
  type PointerEvent,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { cx } from "../cx";
import { movesByKeys } from "../device";
import { Icon, type IconName } from "../icons/Icon";
import { MenuAt } from "./Menu";
import { HOLD_SLOP, TIP_HOLD_MS, Tip } from "./Tip";

/**
 * How the rows under it are drawn. Every row reads it, so a view sets it once: `comfortable` keeps my rows on the right
 * in a gray bubble, `left` draws them as anyone's, `bubbles` puts everyone's words in a bubble, `compact` is one line a
 * row. No provider: `comfortable`.
 */
export interface MessageLook {
  style: "comfortable" | "left" | "bubbles" | "compact";
  /** My bubbles in `bubbles`: the theme’s ink, a tint of `mine`, or its solid color. */
  tone: "ink" | "light" | "strong";
  /** The color of my bubbles in `bubbles`. */
  mine: string;
  /** False in a DM: bubbles keep the speaker's name for screen readers. */
  names: boolean;
  /** False where the sides say who spoke (a DM with mine on the right): the other side's rows show no face. */
  faces?: boolean;
}
export const MessageLookContext = createContext<MessageLook | null>(null);

/** In a bubble the quoted message sits directly above the words. */
const BubbleQuote = createContext<ReactNode>(null);
/**
 * Anchor to the bubble itself, even when reactions, a file or a thread follow it. `stamp`: the time and its receipt
 * inside the bubble, at its bottom end after the words.
 */
const BubbleEdge = createContext<{ text: ReactNode; card: ReactNode; stamp: ReactNode } | null>(null);
/** A grouped row's time for its hover bar (`MessageBarTime`), in the looks with no bubbles. */
const BarTime = createContext<ReactNode>(null);
/**
 * Where a done reply's work says itself (`ToolBlock`'s `quiet`, ADR 0273, addendum of 2026-12-14, second round): its
 * name's line, where one shows and holds no words (Compact's does: there the work follows them). Null in a message with
 * no such line: the work says itself where that line would be. Undefined outside a message.
 */
export const WorkPlace = createContext<HTMLElement | null | undefined>(undefined);

export interface MessageProps extends Omit<HTMLAttributes<HTMLElement>, "children"> {
  /** In grouped bubbles, the last message carries the turn's avatar. */
  avatar?: ReactNode;
  author: ReactNode;
  /** Plain name in place of a profile trigger when the author is off screen. */
  authorLabel?: string;
  /** Details that still matter in a DM, such as a reminder or who asked the agent. */
  tags?: ReactNode;
  time: ReactNode;
  /**
   * The time as plain words ("8:39 PM"), for a time that is a clock and not a live count. In `bubbles` it puts the time
   * inside the bubble after its words, with the receipt beside it, on the last line when there is room for it.
   */
  timeText?: string;
  /**
   * Details behind the time, never in the header: "terça-feira, 14 de outubro
   * às 21:10 · sonnet 5.5 · 1.240 tokens · US$ 0,004". Shown in a tooltip on
   * hover or keyboard focus of the time (and read by screen readers).
   */
  meta?: ReactNode;
  /**
   * A faint word next to the time with a glass tip that says why (on hover
   * or keyboard focus): "entrou na conversa" on a reply nobody asked for.
   */
  note?: { label: ReactNode; tip: ReactNode };
  /**
   * A small glyph before the time that says where the message came from (an outside chat app), its words as its
   * accessible name. Unlike the head, it shows on every row: my own, grouped ones and bubbles.
   */
  mark?: ReactNode;
  /** A person-facing state on the header line, with an icon (or a `mark`, e.g. a PixelSpinner): "enviando…". */
  status?: { icon?: IconName; mark?: ReactNode; label: ReactNode };
  /** A new row: slides in (opacity/transform only; none with reduced motion). */
  entering?: boolean;
  /** Same author as the previous message: continue in the same column without another header. */
  grouped?: boolean;
  /** Agent still writing: adds the `agent` cursor at the end of the text. */
  streaming?: boolean;
  /**
   * An agent at work before its first words: only its face shows, the name and time stay for screen readers until the
   * words arrive (the same row, so nothing moves).
   */
  waiting?: boolean;
  agent?: boolean;
  /**
   * The viewer's own row: on the right in a bubble (`MessageText`), no face or name on screen (both stay for screen
   * readers); the time goes under the bubble, a sending state in its place.
   */
  own?: boolean;
  /** Its place in the speaker’s run. Only the corners facing another bubble tighten. */
  run?: "solo" | "start" | "mid" | "end";
  /** The message text (use `MessageText`), plus attachments or cards. */
  children: ReactNode;
  /** The message this one answers, in one line: on top of the words in a bubble, else above the row, joined to its face. */
  quote?: ReactNode;
  /** Nothing in a `MessageText` (a card, a picture): in `bubbles` its name and time stay above it, with no bubble. */
  bare?: boolean;
  /** A request or work update is the last bubble in this message. Keep the face beside it, below any words. */
  bubbleTail?: boolean;
  /** The name's color in `bubbles`, on a light and on a dark surface. */
  nameColor?: readonly [string, string];
  /** Lays the body out as a column (approval cards). */
  stacked?: boolean;
  /**
   * Muted, at the end of the header's line, or in a grouped message's gutter (e.g. the receipt check). In `bubbles`
   * never on the words: it shows beside the bubble on hover, keyboard focus or a long press, mine on its left.
   */
  aside?: ReactNode;
  /** A line under the message, the same on a first and a grouped one (e.g. a receipt with words). */
  foot?: ReactNode;
  /**
   * The row's actions for a finger, which has no hover: a long press on the row (not on a link, a button, a picture
   * or a video in it) opens these items (`MenuReactions`, `MenuItem`…) in a menu beside the row, under it or over it,
   * never on its text, and lights the row while it is open. A tap does what it does anywhere (opens a link, plays a
   * video). A mouse or a keyboard gets the row's bar (`.ac-msg__actions`) and the right click instead.
   */
  menu?: { label: string; items: ReactNode };
}

/**
 * A long press on these keeps the browser's own (select, open, save the picture), a popover's or a menu's trigger too
 * (`aria-haspopup`): no row menu opens.
 */
const OWN_PRESS =
  "a[href], button, input, textarea, select, label, summary, [role='button'], [tabindex='0'], [aria-haspopup], img, video, audio";

/**
 * The touch menu's reactions and most of two items (130px), 2px off the row and 8px inside the window. A row with less
 * room over and under it fills the screen, and the menu opens at the tap; with more, beside the row, and the rest of
 * its items scroll.
 */
const MENU_ROOM = 140;

/** A finger on the row itself, not on a link, a button or a picture in it. */
function rowPress(e: PointerEvent<HTMLElement>) {
  if (e.pointerType !== "touch") return false;
  // The menu's own presses bubble here through its portal.
  if (!(e.target instanceof Element) || !e.currentTarget.contains(e.target)) return false;
  return e.target === e.currentTarget || !e.target.closest(OWN_PRESS);
}

/** Where the row's menu opens: beside the row's part on screen, or at the tap (`tap`, in the row). Null: off screen. */
function menuPlace(row: HTMLElement, tap: { x: number; y: number }) {
  const box = row.getBoundingClientRect();
  const top = Math.max(box.top, 0);
  const bottom = Math.min(box.bottom, window.innerHeight);
  if (bottom < top) return null;
  if (Math.max(top, window.innerHeight - bottom) < MENU_ROOM) return { x: box.left + tap.x, y: box.top + tap.y };
  return { x: box.left, y: top, width: box.width, height: bottom - top };
}

const OWN_TAIL_EXCLUDE = new Set(["ac-msg__actions", "ac-msg__own-foot", "ac-msg__stamp"]);
const labelledRows = new WeakMap<HTMLElement, { els: Element[]; cls: string }>();
const isMessageRow = (el: Element | null): el is HTMLElement => Boolean(el?.classList.contains("ac-msg"));
const flag = (el: Element, name: string, on: boolean) => {
  if (on !== el.hasAttribute(name)) el.toggleAttribute(name, on);
};

/** What `row` needs to know of the one above it, whichever of the two changed. */
function markAfter(row: HTMLElement, above: Element | null) {
  const message = isMessageRow(above);
  flag(row, "data-after-msg", message);
  flag(row, "data-after-question", Boolean(above?.hasAttribute("data-question")));
  flag(row, "data-after-ask-question", Boolean(above?.hasAttribute("data-ask-question")));
  flag(row, "data-after-ends-talk", Boolean(above?.hasAttribute("data-ends-talk")));
  flag(row, "data-after-bubble-interrupted", message && above.hasAttribute("data-bubble-interrupted"));
  flag(
    row,
    "data-after-bare",
    message &&
      above.getAttribute("data-look") === "bubbles" &&
      above.hasAttribute("data-bare") &&
      !above.hasAttribute("data-has-bubble-card"),
  );
}

/**
 * Parts come and go in a row that doesn't render again: its reactions, its thread's line, a card once its data is in.
 * One observer for every row, and only what stands right under the words is looked at.
 */
let partsWatch: MutationObserver | null = null;
function watchParts(body: Element) {
  if (typeof MutationObserver === "undefined") return;
  partsWatch ??= new MutationObserver((records) => {
    const rows = new Set<HTMLElement>();
    for (const { target } of records) {
      if (!(target instanceof Element)) continue;
      const at = target.classList.contains("ac-msg__body") ? target : target.parentElement;
      if (at?.classList.contains("ac-msg__body") && isMessageRow(at.parentElement)) rows.add(at.parentElement);
    }
    for (const row of rows) syncMessageRow(row);
  });
  partsWatch.observe(body, { childList: true, subtree: true });
}

function isBodyPart(el: Element): boolean {
  return !el.classList.contains("ac-visually-hidden") && !el.classList.contains("ac-msg__actions");
}

/**
 * Structural states the message CSS reads as attributes instead of `:has(...)` and sibling combinators: WebKitGTK
 * invalidates and re-matches every row's descendants for each such selector when a page of rows is prepended.
 * Reads only the row's own tree/classes (no layout), and runs for a row when its children change.
 */
function syncMessageRow(row: HTMLElement): void {
  const body = row.querySelector<HTMLElement>(":scope > .ac-msg__body");
  if (!body) return;
  markAfter(row, row.previousElementSibling);
  const els = [...body.children];
  const sig = `${row.className}|${els.map((e) => `${e.tagName}.${e.className}${e.hasChildNodes() ? "" : " empty"}`).join("|")}`;
  const prevSig = labelledRows.get(row);
  if (prevSig && prevSig.cls === sig && prevSig.els.length === els.length && prevSig.els.every((e, i) => e === els[i]))
    return;
  labelledRows.set(row, { els, cls: sig });
  const toggle = (el: Element, name: string, on: boolean) => {
    if (on) {
      if (!el.hasAttribute(name)) el.setAttribute(name, "");
    } else if (el.hasAttribute(name)) el.removeAttribute(name);
  };
  const set = (el: Element, name: string, on: boolean) => toggle(el, name, on);
  // Clear our previous transient attrs on direct children (React may have reused an element with another role).
  for (const el of els) {
    for (const name of [
      "data-part",
      "data-part-first",
      "data-after-text",
      "data-after-head",
      "data-after-head-tools",
      "data-after-bubble-head",
      "data-after-bubble-head-tools",
      "data-after-hidden-first",
      "data-after-head-direct",
      "data-after-text-direct",
      "data-after-headline-tools",
      "data-after-bubble-head-avatar",
      "data-after-bubble-head-avatar-tools",
      "data-bubble-first",
      "data-bubble-next",
      "data-bubble-end",
      "data-next-eventpill",
      "data-after-bubble",
      "data-after-quiet",
    ])
      el.removeAttribute(name);
  }
  const prevRow = row.previousElementSibling;
  const nextRow = row.nextElementSibling;
  toggle(
    row,
    "data-ask-question",
    els.some((e) => e.matches(".rq[data-ask-kind='question']")),
  );
  toggle(row, "data-ask-alone-dated", Boolean(row.querySelector(".rq.rq--alone.rq--dated")));
  toggle(row, "data-has-thread", Boolean(row.querySelector(".thread-line")));
  toggle(row, "data-thread-open", Boolean(row.querySelector(".thread-line[aria-pressed='true']")));
  toggle(row, "data-has-card-kinds", Boolean(row.querySelector(".rq, .mi-card, .iw-card, .brw-ac")));
  toggle(row, "data-no-text", !row.querySelector(".ac-msg__text"));
  toggle(
    row,
    "data-has-card",
    els.some((e) => e.matches(".ac-msgcard, .ac-eventpill")),
  );
  toggle(
    row,
    "data-has-bubble-card",
    els.some((e) => e.matches(".ac-msgcard--bubble")),
  );
  toggle(
    row,
    "data-head-card",
    Boolean(els[0]?.classList.contains("ac-visually-hidden") && els[1]?.classList.contains("ac-msgcard")),
  );
  const textEl = els.find((e) => e.matches(".ac-msg__text"));
  let interrupted = false;
  if (textEl) {
    const at = els.indexOf(textEl);
    for (let i = at + 1; i < els.length; i++) {
      const el = els[i];
      if (!el || el.matches(".ac-msgcard--bubble, .ac-msg__actions, .ac-msg__stamp") || el.childNodes.length === 0)
        continue;
      interrupted = true;
      break;
    }
  }
  // The earlier CSS `:has(> .ac-msg__body > :is(.ac-msg__text, .ac-msgcard--bubble) ~ :not(...))` counted any element
  // after a bubble, not only after text.
  if (!interrupted) {
    const firstBubble = els.findIndex((e) => e.matches(".ac-msg__text, .ac-msgcard--bubble"));
    if (firstBubble !== -1)
      interrupted = els
        .slice(firstBubble + 1)
        .some((e) => !e.matches(".ac-msgcard--bubble, .ac-msg__actions, .ac-msg__stamp") && e.childNodes.length > 0);
  }
  toggle(row, "data-bubble-interrupted", interrupted);
  toggle(
    row,
    "data-receipt-check",
    Boolean(body.querySelector(".ac-msg__bubble-check .ac-receipt .ac-receipt__check")),
  );
  toggle(
    row,
    "data-receipt-seen",
    Boolean(body.querySelector(".ac-msg__bubble-check .ac-receipt__seen .ac-receipt__check")),
  );
  toggle(row, "data-next-grouped", Boolean(nextRow?.classList.contains("ac-msg--grouped")));
  if (isMessageRow(prevRow)) toggle(prevRow, "data-next-grouped", row.classList.contains("ac-msg--grouped"));
  let ownTail = false;
  if (row.classList.contains("ac-msg--own") && textEl) {
    for (let i = els.indexOf(textEl) + 1; i < els.length; i++) {
      const el = els[i];
      if (!el || [...OWN_TAIL_EXCLUDE].some((c) => el.classList.contains(c))) continue;
      if (el.childNodes.length > 0) {
        ownTail = true;
        break;
      }
    }
  }
  toggle(row, "data-own-tail", ownTail);
  if (isMessageRow(nextRow) && nextRow.classList.contains("ac-msg--own"))
    toggle(nextRow, "data-prev-own-tail", ownTail);
  if (isMessageRow(nextRow)) markAfter(nextRow, row);

  // Walk the body's direct children in order: each rule reads only relations set here.
  let prevMeaningful: Element | undefined;
  let prevPrevMeaningful: Element | undefined;
  let sawTextOrMedia = false;
  let firstMeaningful = true;
  for (let i = 0; i < els.length; i++) {
    const el = els[i];
    if (!el) continue;
    const meaningful = isBodyPart(el);
    const prevEl = els[i - 1];
    const nextEl = els[i + 1];
    if (meaningful) {
      set(el, "data-part", true);
      if (firstMeaningful) {
        set(el, "data-part-first", true);
        firstMeaningful = false;
      }
      set(el, "data-after-text", sawTextOrMedia);
      const head = (x: Element | undefined) => Boolean(x?.matches(".ac-msg__head:not(.ac-msg__bubble-head)"));
      const bubbleHead = (x: Element | undefined) => Boolean(x?.matches(".ac-msg__bubble-head"));
      const away = (x: Element | undefined) => Boolean(x?.matches(".ac-tools--away:not([data-open])"));
      set(el, "data-after-head", head(prevMeaningful));
      set(el, "data-after-head-tools", away(prevMeaningful) && head(prevPrevMeaningful));
      set(el, "data-after-bubble-head", bubbleHead(prevMeaningful));
      set(el, "data-after-bubble-head-tools", away(prevMeaningful) && bubbleHead(prevPrevMeaningful));
      set(el, "data-after-quiet", Boolean(prevMeaningful?.matches(".ac-tools--quiet")));
      const bubbleHeadAvatar = (x: Element | undefined) =>
        Boolean(x?.matches(".ac-msg__bubble-head") && x.querySelector(":scope > .ac-msg__avatar"));
      set(
        el,
        "data-after-bubble-head-avatar",
        bubbleHeadAvatar(prevMeaningful) && !(away(prevMeaningful) || bubbleHead(prevMeaningful)),
      );
      set(el, "data-after-bubble-head-avatar-tools", away(prevMeaningful) && bubbleHeadAvatar(prevPrevMeaningful));
      set(
        el,
        "data-after-headline-tools",
        away(prevMeaningful) &&
          (bubbleHead(prevPrevMeaningful) ||
            Boolean(prevPrevMeaningful?.classList.contains("ac-visually-hidden") && prevPrevMeaningful === els[0])),
      );
      if (el.matches(".ac-msg__text, .ac-msg-media")) sawTextOrMedia = true;
      if (
        (el.matches(".ac-msg__text") || el.matches(".ac-msg__head:not(.ac-msg__bubble-head)")) &&
        nextEl?.matches(".ac-eventpill")
      )
        set(el, "data-next-eventpill", true);
      if (el.matches(".ac-msg__text") || el.matches(".ac-msgcard--bubble")) {
        const isBubblePrev = Boolean(prevEl?.matches(".ac-msg__text, .ac-msgcard--bubble"));
        if (!isBubblePrev) set(el, "data-bubble-first", true);
        if (prevEl?.matches(".ac-msg__text, .ac-msgcard--bubble")) set(el, "data-after-bubble", true);
        if (nextEl?.matches(".ac-msgcard--bubble")) set(el, "data-bubble-next", true);
        if (
          nextEl &&
          !nextEl.matches(".ac-msgcard--bubble, .ac-msg__actions, .ac-msg__stamp") &&
          nextEl.childNodes.length > 0
        )
          set(el, "data-bubble-end", true);
        if (el.matches(".ac-msg__text") && nextEl?.matches(".ac-eventpill")) set(el, "data-next-eventpill", true);
      }
      prevPrevMeaningful = prevMeaningful;
      prevMeaningful = el;
    } else {
      // Hidden/action elements: relations in the rules are between shown parts except the immediate hidden head.
      if (el.classList.contains("ac-visually-hidden") && el === els[0]) {
        if (nextEl) set(nextEl, "data-after-hidden-first", true);
      }
    }
    if (prevEl?.matches(".ac-msg__text") && el.matches(".ac-eventpill")) set(el, "data-after-text-direct", true);
    if (prevEl?.matches(".ac-visually-hidden, .ac-msg__head") && el.matches(".rq-open"))
      set(el, "data-after-head-direct", true);
    if (prevEl?.matches(".ac-visually-hidden, .ac-msg__head") && el.matches(".ac-eventpill"))
      set(el, "data-after-head-direct", true);
    if (prevEl?.matches(".ac-msg__head") && el.matches(".ac-eventpill")) set(el, "data-after-head-direct", true);
  }
}

/** A chat line: avatar, author, time and text. Agents are told apart by the avatar only. */
export function Message({
  avatar,
  author,
  authorLabel,
  tags,
  time,
  timeText,
  meta,
  note,
  mark,
  status,
  entering,
  grouped,
  streaming,
  waiting,
  agent,
  own,
  run = "solo",
  children,
  quote,
  bare,
  bubbleTail,
  nameColor,
  stacked,
  aside,
  foot,
  menu,
  className,
  onFocus,
  onBlur,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onClickCapture,
  onContextMenu,
  style,
  ...rest
}: MessageProps) {
  const look = useContext(MessageLookContext);
  const drawn = look?.style ?? "comfortable";
  // In `left` and `compact` a row of mine is a row like anyone's.
  const mine = own && (drawn === "comfortable" || drawn === "bubbles");
  const bubbles = drawn === "bubbles";
  const inBubble = bubbles && !bare;
  const named = look?.names !== false;
  const quoteInBubble = (inBubble || mine) && !bare;
  const first = !grouped && !waiting && !mine;
  const showName = first && (!bubbles || named);
  const showHead = showName || (first && Boolean(tags || note));
  // In a bubble with words the time is the bubble's, after them, with its receipt: always seen, as in a phone's chat.
  const stamped = inBubble && !waiting && timeText !== undefined;
  // Elsewhere in bubbles, a time without a visible byline sits off the words, on hover and keyboard focus.
  const peekTime = bubbles && !waiting && !stamped && (mine || grouped || !named);
  const tipId = useId();
  const noteId = useId();
  const row = useRef<HTMLElement>(null);
  // Label this row's parts/relations for the CSS (`data-*` instead of `:has()`/`+`/`~`, which re-match every row on
  // a prepend in WebKitGTK). Reads only classes/tree, never geometry; runs before paint.
  useLayoutEffect(() => {
    if (row.current) syncMessageRow(row.current);
  });
  useLayoutEffect(() => {
    const body = row.current?.querySelector(":scope > .ac-msg__body");
    if (body) watchParts(body);
  }, []);
  const tap = useRef({ x: 0, y: 0 });
  // A finger held on the row: where it went down, and the timer that opens the menu.
  const press = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> } | null>(null);
  // The press opened the menu: the click that ends it is the press's, not the row's.
  const held = useRef(false);
  const endPress = () => {
    if (press.current) clearTimeout(press.current.timer);
    press.current = null;
  };
  useEffect(
    () => () => {
      if (press.current) clearTimeout(press.current.timer);
    },
    [],
  );
  const [menuAt, setMenuAt] = useState<ReturnType<typeof menuPlace>>(null);
  const openMenu = (x: number, y: number) => {
    endPress();
    const el = row.current;
    if (!el) return;
    held.current = true;
    // Whatever a held finger began to select (iOS) goes: the menu's Copiar texto copies it.
    window.getSelection()?.removeAllRanges();
    const box = el.getBoundingClientRect();
    tap.current = { x: x - box.left, y: y - box.top };
    setMenuAt(menuPlace(el, tap.current));
  };
  const menuOpen = Boolean(menu) && menuAt !== null;
  const last = run === "end" || run === "solo";
  // Keep one column through the turn, including a row made up entirely of a request or work update.
  const faceLane =
    bubbles && !mine && named && look?.faces !== false && !waiting && (inBubble || bubbleTail || grouped || !last);
  const endFace = faceLane && last && avatar && <span className="ac-msg__avatar ac-msg__bubble-face">{avatar}</span>;
  const footed = mine && !bubbles && last;
  // A grouped row's receipt: in the gutter, or with no faces (so no gutter) on the line under the words.
  const groupedAside = Boolean(aside || mark) && grouped && !mine && !bubbles;
  // Compact keeps the name and the words on one line with nothing between them (ADR 0273, addendum of 2026-12-14,
  // second round): a receipt ends the words instead, unless there are none (a card alone).
  const wordsAside = drawn === "compact" && !grouped && !mine && !bare;
  const headAside = !grouped && !mine && !wordsAside && !stamped && (!bubbles || (named && !waiting));
  // In bubbles a receipt never sits on the words: it shows on hover, keyboard focus or a long press. In a bubble's own
  // box when there is one (mine on its left, someone else's on the corner away from their face); mine with no bubble
  // (a file alone) beside what it sent.
  const cornerAside = inBubble && !stamped && (mine || faceLane);
  const bodyAside = mine && bubbles && !inBubble;
  const asideNode = aside && (
    <span className={cx("ac-msg__aside", bubbles && !stamped && "ac-msg__bubble-check")}>{aside}</span>
  );
  const markNode = mark && (
    <span className="ac-msg__mark" data-via="">
      {mark}
    </span>
  );
  const gutterAside = groupedAside && look?.faces !== false;
  const footAside = groupedAside && look?.faces === false;
  // A done reply's work on the name's line (`WorkPlace`): in Bolhas right after the name, as the time there shows only
  // on hover, elsewhere after the time and its note.
  const workOnName = showName && drawn !== "compact";
  const [workPlace, setWorkPlace] = useState<HTMLElement | null>(null);
  const workSlot = workOnName && <span ref={setWorkPlace} className="ac-msg__work" />;
  // The keys' focus in my row: its head is hidden, so its time's details open under its bubble.
  const [keysIn, setKeysIn] = useState(false);
  useEffect(() => {
    if (!menuOpen) return;
    // The menu follows its row and closes when the row leaves the screen: a phone's keyboard going down resizes the
    // page, the list scrolls, or a row above changes height (a reply still being written).
    let frame = requestAnimationFrame(function follow() {
      const next = row.current && menuPlace(row.current, tap.current);
      setMenuAt((at) =>
        at && next && at.x === next.x && at.y === next.y && at.width === next.width && at.height === next.height
          ? at
          : next,
      );
      frame = requestAnimationFrame(follow);
    });
    return () => cancelAnimationFrame(frame);
  }, [menuOpen]);
  const clock = meta ? (
    // Keep the full date, model and usage available even when there is no visible byline.
    <Tip
      className="ac-msg__time ac-msg__time--details"
      tip={meta}
      look="ac-msg__tip"
      align={(peekTime && !mine) || stamped ? "end" : "start"}
      tabIndex={!peekTime && !stamped && (grouped || mine || waiting) ? -1 : 0}
      aria-describedby={tipId}
    >
      {time}
      <span id={tipId} hidden>
        {meta}
      </span>
    </Tip>
  ) : (
    <span className="ac-msg__time">{time}</span>
  );
  const stampNode = stamped && (
    <span className="ac-msg__in-time">
      {clock}
      {asideNode}
    </span>
  );
  // A grouped row has no name's line for its time: its hover bar says it (`MessageBarTime`), at the row's top end.
  const barTime =
    grouped && !mine && !bubbles && drawn !== "compact" && !waiting ? (
      <Tip className="ac-msg__bar-time" tip={meta} look="ac-msg__tip" align="end" aria-hidden="true">
        {time}
      </Tip>
    ) : null;
  const statusNode = status && (
    <span className="ac-msg__status">
      {status.mark ?? (status.icon ? <Icon name={status.icon} size={14} /> : null)}
      {status.label}
    </span>
  );
  const headStatus = !footed && (!bubbles || (showName && bare));
  const speaker =
    typeof author === "string" ? (
      <span className="ac-msg__name" title={author}>
        {author}
      </span>
    ) : (
      author
    );
  const head = (
    <div className={!showHead ? "ac-visually-hidden" : bubbles ? "ac-msg__head ac-msg__bubble-head" : "ac-msg__head"}>
      {bubbles && !faceLane && showName && look?.faces !== false && avatar && (
        <span className="ac-msg__avatar">{avatar}</span>
      )}
      <span className={cx("ac-msg__author", showHead && !showName && "ac-visually-hidden")}>
        {showName ? speaker : (authorLabel ?? author)}
        {showName && tags}
      </span>
      {showHead && !showName && tags}
      {!bubbles && !grouped && !waiting && !mine && markNode}
      {bubbles && workSlot}
      {!peekTime && !stamped && clock}
      {note && (
        // Focusable so the reason is reachable without a mouse.
        <Tip
          className="ac-msg__note"
          tip={note.tip}
          look="ac-msg__note-tip ac-glass"
          align="center"
          delay={0}
          tabIndex={grouped ? -1 : 0}
          aria-describedby={noteId}
        >
          {note.label}
          <span id={noteId} hidden>
            {note.tip}
          </span>
        </Tip>
      )}
      {/* A run's earlier row of mine has no line under it once sent, so none while it sends: its hidden head
          reads the state out. */}
      {headStatus && statusNode}
      {!bubbles && workSlot}
      {headAside && !cornerAside && asideNode}
    </div>
  );
  // A delivery mark or a live run’s stop button stays visible without changing how the words wrap.
  const hiddenLabel =
    status &&
    !status.mark &&
    !status.icon &&
    typeof status.label === "object" &&
    status.label !== null &&
    "props" in status.label &&
    (status.label as { props?: { className?: string } }).props?.className === "ac-visually-hidden";
  const stamp =
    bubbles && (mark || (!headStatus && status)) ? (
      <div className="ac-msg__stamp" data-empty-status={hiddenLabel && !mark ? "" : undefined}>
        {markNode}
        {!headStatus && statusNode}
      </div>
    ) : null;
  const rowVars = {
    ...(mine && drawn === "bubbles" ? { "--msg-mine": look?.mine } : {}),
    ...(nameColor && drawn === "bubbles" ? { "--msg-name": nameColor[0], "--msg-name-dark": nameColor[1] } : {}),
    // The words' last line keeps the stamp's room (`.ac-msg__text[data-stamp]`): a CSS string of the time.
    ...(stamped ? { "--msg-stamp": JSON.stringify(timeText) } : {}),
  };
  return (
    <article
      ref={row}
      className={cx(
        "ac-msg",
        agent && "ac-msg--agent",
        mine && "ac-msg--own",
        grouped && "ac-msg--grouped",
        streaming && "ac-msg--streaming",
        waiting && "ac-msg--waiting",
        entering && "ac-msg--enter",
        className,
      )}
      aria-busy={streaming || undefined}
      style={{ ...rowVars, ...style } as CSSProperties}
      data-look={look ? drawn : undefined}
      data-bare={bare || undefined}
      data-own={own && !mine ? "true" : undefined}
      data-tone={mine && drawn === "bubbles" ? look?.tone : undefined}
      data-names={bubbles && !named ? "false" : undefined}
      data-faces={look?.faces === false && !mine ? "false" : undefined}
      data-bubble-face={faceLane || undefined}
      data-run={mine || drawn === "bubbles" ? run : undefined}
      data-menu-open={menuOpen ? "true" : undefined}
      data-head-hidden={!showHead || undefined}
      data-reply={quote && !quoteInBubble ? "" : undefined}
      data-bubble-time={peekTime || undefined}
      data-hold-menu={menu ? "" : undefined}
      onFocus={(e) => {
        onFocus?.(e);
        if (footed) setKeysIn(movesByKeys());
      }}
      onBlur={(e) => {
        onBlur?.(e);
        if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setKeysIn(false);
      }}
      onPointerDown={(e) => {
        onPointerDown?.(e);
        endPress();
        held.current = false;
        if (!menu || !rowPress(e)) return;
        const { clientX: x, clientY: y } = e;
        press.current = { x, y, timer: setTimeout(() => openMenu(x, y), TIP_HOLD_MS) };
      }}
      onPointerMove={(e) => {
        onPointerMove?.(e);
        const at = press.current;
        if (at && Math.hypot(e.clientX - at.x, e.clientY - at.y) > HOLD_SLOP) endPress();
      }}
      onPointerUp={(e) => {
        onPointerUp?.(e);
        endPress();
      }}
      onPointerCancel={(e) => {
        onPointerCancel?.(e);
        endPress();
      }}
      onClickCapture={(e) => {
        onClickCapture?.(e);
        if (!held.current) return;
        held.current = false;
        e.preventDefault();
        e.stopPropagation();
      }}
      onContextMenu={(e) => {
        onContextMenu?.(e);
        if (!menu) return;
        // A menu the page opened for this press is the only one: the hold's timer would open a second.
        if (e.defaultPrevented) return endPress();
        // Android's long press opens the page's menu (and selects a word): here it opens the row's, at once.
        if (press.current) openMenu(e.clientX, e.clientY);
        if (held.current) e.preventDefault();
      }}
      {...rest}
    >
      {quote && !quoteInBubble && <div className="ac-msg__reply">{quote}</div>}
      {drawn === "compact" && (
        <span className="ac-msg__clock" aria-hidden="true">
          {time}
        </span>
      )}
      {peekTime && <span className="ac-msg__bubble-time">{clock}</span>}
      {bubbles && !headAside && !cornerAside && !bodyAside && !stamped && asideNode}
      {!inBubble && !bubbleTail && endFace}
      {mine || look?.faces === false || (bubbles && !waiting) ? null : grouped ? (
        // Same width as the avatar column. A grouped row's receipt stands here, always seen: the row's bar, at its
        // right end, never covers it. Its time is in the bar (`MessageBarTime`), and in the hidden header.
        <span
          className={cx("ac-msg__gutter", gutterAside && "ac-msg__gutter--aside")}
          aria-hidden={gutterAside ? undefined : true}
        >
          {gutterAside && (
            <span className="ac-msg__aside">
              {markNode}
              {aside}
            </span>
          )}
        </span>
      ) : (
        <span className="ac-msg__avatar">{avatar}</span>
      )}
      <div className="ac-msg__body" style={stacked ? { display: "flex", flexDirection: "column" } : undefined}>
        {head}
        {/* My own name stays off screen, but the app that sent these words must still be visible. */}
        {mine && !grouped && tags}
        <BubbleQuote.Provider value={quoteInBubble ? quote : null}>
          <BubbleEdge.Provider
            value={{
              text:
                faceLane && inBubble ? (
                  <>
                    {!bubbleTail && endFace}
                    {!stamped && asideNode}
                  </>
                ) : cornerAside || wordsAside ? (
                  asideNode
                ) : null,
              card: bubbleTail && endFace,
              stamp: stampNode,
            }}
          >
            <BarTime.Provider value={barTime}>
              <WorkPlace.Provider value={workOnName ? workPlace : null}>{children}</WorkPlace.Provider>
            </BarTime.Provider>
          </BubbleEdge.Provider>
        </BubbleQuote.Provider>
        {bodyAside && asideNode}
        {stamp}
        {footed && (
          // The head (hidden) reads the time; here it is for the eye, its details on hover. One per run: its rows
          // are minutes apart at most (they group). The receipt's mark ends this line, so it never adds one. A
          // sending state stands in the same line's box, so the row keeps its size when the time takes its place.
          <div className="ac-msg__own-foot">
            {status ? (
              <span className="ac-msg__own-time ac-msg__status">
                {status.mark ?? (status.icon ? <Icon name={status.icon} size={14} /> : null)}
                {status.label}
              </span>
            ) : (
              <>
                {markNode}
                <Tip
                  className="ac-msg__own-time"
                  tip={meta}
                  look="ac-msg__tip"
                  align="end"
                  open={keysIn}
                  aria-hidden="true"
                >
                  {time}
                </Tip>
                {asideNode}
              </>
            )}
          </div>
        )}
        {mine && !bubbles && !footed && markNode && <div className="ac-msg__own-foot">{markNode}</div>}
        {/* A row with no bar (a conversation I only read): its time on hover at the same top end. */}
        {barTime && <span className="ac-msg__bar-alone">{barTime}</span>}
        {(foot || footAside) && (
          <div className="ac-msg__foot">
            {footAside && (
              <span className="ac-msg__aside">
                {markNode}
                {aside}
              </span>
            )}
            {foot}
          </div>
        )}
      </div>
      {menu &&
        menuAt &&
        // On the page itself: the row's containment (a list's `content-visibility`) would place a fixed box in it.
        createPortal(
          <MenuAt at={menuAt} onClose={() => setMenuAt(null)} follows label={menu.label} align="end">
            {menu.items}
          </MenuAt>,
          document.body,
        )}
    </article>
  );
}

/** At the end of the last request or work bubble, above any reactions or thread link. */
export function MessageBubbleEnd() {
  const face = useContext(BubbleEdge)?.card;
  return face ? <div className="ac-msg__bubble-end">{face}</div> : null;
}

export interface MessageTextProps extends HTMLAttributes<HTMLDivElement> {
  /** False when this is a continuation and the first text already carries the quote. */
  opens?: boolean;
}

export function MessageText({ className, opens = true, children, ...rest }: MessageTextProps) {
  const quote = useContext(BubbleQuote);
  const edge = useContext(BubbleEdge);
  const stamp = opens ? edge?.stamp : null;
  return (
    <div className={cx("ac-msg__text", className)} data-stamp={stamp ? "" : undefined} {...rest}>
      {opens && quote && <div className="ac-msg__reply">{quote}</div>}
      {children}
      {opens && edge?.text}
      {stamp}
    </div>
  );
}

/**
 * A grouped row's time, first in its hover bar (`.ac-msg__actions`): the row has no name's line to say it, and the
 * bar stands where a time on its first line would, at the row's top end. Nothing outside such a row.
 */
export function MessageBarTime() {
  return useContext(BarTime);
}

/**
 * What a message came through ("via Claude Code", "via WhatsApp"), for `Message`'s `mark`: a glyph and the words, quiet
 * as the time it stands before ("via Claude Code · 14:02"), the whole sentence in the kit's tip on hover, focus or a
 * tap. In a grouped row's gutter the glyph alone shows; the words stay in its tip. `href`: what it came through has a
 * page of its own (the post on a public network), which the words open in a new tab; a long press shows the tip.
 */
export function MessageVia({
  glyph,
  label,
  tip,
  href,
}: {
  glyph: ReactNode;
  label: string;
  tip: string;
  href?: string;
}) {
  const id = useId();
  if (href)
    return (
      <Tip button tip={tip} look="ac-msg__tip">
        <a className="ac-msg__via" href={href} target="_blank" rel="noopener noreferrer">
          {glyph}
          <span className="ac-msg__via-label">{label}</span>
        </a>
      </Tip>
    );
  return (
    <Tip className="ac-msg__via" tip={tip} look="ac-msg__tip" tabIndex={0} aria-describedby={id}>
      {glyph}
      <span className="ac-msg__via-label">{label}</span>
      <span id={id} hidden>
        {tip}
      </span>
    </Tip>
  );
}

/** "Hoje", "Ontem", a date. */
/** `day`: the day's ISO time, which the list's floating date reads while it scrolls (`data-day`). */
export function DayDivider({ children, day }: { children: ReactNode; day?: string }) {
  return (
    <div className="ac-divider" data-day={day}>
      {children}
    </div>
  );
}
