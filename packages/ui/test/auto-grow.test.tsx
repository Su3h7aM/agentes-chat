import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { useAutoGrow } from "../src/components/Field";

afterEach(cleanup);

function Box({ value }: { value: string }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useAutoGrow(ref, value);
  return (
    <div>
      <textarea ref={ref} value={value} readOnly aria-label="text" />
    </div>
  );
}

describe("a textarea as tall as its text", () => {
  // Folding the box itself to "auto" to measure it laid the page out at one line: a chat list scrolled to its end
  // above the composer was clamped up by the line it gained and stayed there (a Korean syllable replacing its first
  // letter, in the Mac app). The box only ever takes its final height; a hidden copy is what gets measured.
  test("text replaced (an input method turning ㄱ into 가) never folds the box to auto", async () => {
    const { container, rerender } = render(<Box value={"첫 줄\n"} />);
    const box = container.querySelector("textarea") as HTMLTextAreaElement;
    const styles: string[] = [];
    const watch = new MutationObserver((records) => {
      for (const r of records) styles.push(r.oldValue ?? "");
    });
    watch.observe(box, { attributes: true, attributeFilter: ["style"], attributeOldValue: true });
    rerender(<Box value={"첫 줄\nㄱ"} />);
    rerender(<Box value={"첫 줄\n가"} />);
    rerender(<Box value={"첫 줄"} />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    watch.disconnect();
    styles.push(box.getAttribute("style") ?? "");
    expect(styles.some((s) => /height:\s*auto/.test(s))).toBe(false);
    // The copy it measured is gone.
    expect(container.querySelectorAll("textarea")).toHaveLength(1);
  });
});
