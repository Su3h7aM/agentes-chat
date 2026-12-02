import { type ReactNode, useEffect } from "react";
import { createPortal } from "react-dom";

/**
 * The glass bar of a multi-select (Drive, Threads): fixed at the bottom of the work area, centered on it.
 * Hung from `.shell__work`, beside the sidebar: inside the page it would sit under the list (the page is
 * a containing block, layout.css `.shell__main`, so neither `sticky` nor
 * `fixed` reaches the bottom on a short list).
 */
export function SelectionBar({ label, children }: { label: string; children: ReactNode }) {
  // Lifts the toasts over the bar (layout.css `data-selection-bar`), without a `body:has()` that rechecks the document.
  useEffect(() => {
    const body = document.body;
    const count = Number(body.dataset.selectionBar ?? 0) + 1;
    body.dataset.selectionBar = String(count);
    return () => {
      const left = Number(body.dataset.selectionBar ?? 1) - 1;
      if (left > 0) body.dataset.selectionBar = String(left);
      else delete body.dataset.selectionBar;
    };
  }, []);
  return createPortal(
    <div className="drive-selbar" role="toolbar" aria-label={label}>
      {children}
    </div>,
    document.querySelector(".shell__work") ?? document.body,
  );
}
