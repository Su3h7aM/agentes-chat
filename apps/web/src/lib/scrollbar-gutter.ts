/**
 * Whether `scrollbar-gutter: stable` really keeps the scrollbar's room. WebKitGTK 2.54 answers
 * `CSS.supports("scrollbar-gutter", "stable")` with true yet reserves 0px beside a list that doesn't scroll, so a row
 * measures at one width while the list fits and at another once it scrolls. Support can't be asked, only measured.
 */

/** What two probe boxes measured: the room beside each one's content (`offsetWidth - clientWidth`). */
export interface GutterProbe {
  /** A box with `overflow-y: auto; scrollbar-gutter: stable` and a short child. */
  stable: number;
  /** A box with `overflow-y: scroll`, which always shows its scrollbar. */
  forced: number;
}

/** True when `scrollbar-gutter: stable` keeps none of the room a scrollbar takes, where a forced scrollbar does take it. */
export function gutterIgnored({ stable, forced }: GutterProbe): boolean {
  return forced > 0 && stable === 0;
}

/** Measures the two boxes in the document, or null where nothing can be measured (no layout, as in a test DOM). */
export function measureGutter(doc: Document = document): GutterProbe | null {
  const host = doc.body;
  if (!host) return null;
  const box = (overflow: string) => {
    const el = doc.createElement("div");
    el.setAttribute("aria-hidden", "true");
    el.style.cssText = `position:absolute;left:-9999px;top:0;width:100px;height:100px;visibility:hidden;pointer-events:none;overflow-y:${overflow}`;
    const child = doc.createElement("div");
    child.style.cssText = "height:10px";
    el.append(child);
    return el;
  };
  const a = box("auto");
  a.style.scrollbarGutter = "stable";
  const b = box("scroll");
  host.append(a, b);
  try {
    // No layout (a test DOM): both read 0, and nothing is learned.
    if (b.offsetWidth === 0) return null;
    return { stable: a.offsetWidth - a.clientWidth, forced: b.offsetWidth - b.clientWidth };
  } finally {
    a.remove();
    b.remove();
  }
}

/** Marks `<html data-gutter="none">` when `scrollbar-gutter: stable` reserves nothing, for the scrollers in layout.css. */
export function markScrollbarGutter(
  doc: Document | undefined = typeof document === "undefined" ? undefined : document,
) {
  if (!doc) return;
  const probe = measureGutter(doc);
  if (probe && gutterIgnored(probe)) doc.documentElement.dataset.gutter = "none";
}
