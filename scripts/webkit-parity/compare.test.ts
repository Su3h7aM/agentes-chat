import { describe, expect, test } from "bun:test";
import {
  describeDelta,
  diffElementMetrics,
  diffGeometryFindings,
  formatReport,
  type LandmarkMetrics,
  percentile,
  pixelDiffExpression,
  sameFamily,
  summarizeFrames,
} from "./compare";

const metrics = (overrides: Partial<LandmarkMetrics> = {}): LandmarkMetrics => ({
  width: 320,
  height: 40,
  top: 8,
  left: 16,
  scrollWidth: 320,
  clientWidth: 304,
  scrollbarWidth: 16,
  fontSize: 14,
  lineHeight: 20,
  fontFamily: "Inter, sans-serif",
  fontWeight: "600",
  color: "rgb(20, 20, 20)",
  backgroundColor: "rgba(0, 0, 0, 0)",
  borderRadius: "8px",
  overflowX: "visible",
  overflowY: "auto",
  ...overrides,
});

describe("percentile", () => {
  test("uses nearest rank on an ascending list", () => {
    const sorted = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(sorted, 50)).toBe(5);
    expect(percentile(sorted, 95)).toBe(10);
    expect(percentile(sorted, 0)).toBe(1);
    expect(percentile(sorted, 100)).toBe(10);
  });

  test("is zero for an empty list", () => {
    expect(percentile([], 99)).toBe(0);
  });
});

describe("summarizeFrames", () => {
  test("summarizes a steady 60 Hz run with two long frames", () => {
    const deltas = [16.7, 16.7, 16.7, 16.7, 16.7, 16.7, 16.7, 16.7, 25, 40];
    const s = summarizeFrames(deltas);
    expect(s.count).toBe(10);
    expect(s.max).toBe(40);
    expect(s.p50).toBe(16.7);
    expect(s.dropped20ms).toBe(2);
    expect(s.dropped33ms).toBe(1);
    expect(s.jankRatio).toBeCloseTo(0.1, 10);
    expect(s.fps).toBeCloseTo((10 * 1000) / deltas.reduce((a, b) => a + b, 0), 10);
  });

  test("counts an interval of exactly 33 ms as not dropped and one just over as dropped", () => {
    const s = summarizeFrames([33, 33.01]);
    expect(s.dropped33ms).toBe(1);
    expect(s.dropped20ms).toBe(2);
  });

  test("returns zeros for no frames", () => {
    expect(summarizeFrames([])).toEqual({
      count: 0,
      fps: 0,
      p50: 0,
      p95: 0,
      p99: 0,
      max: 0,
      dropped20ms: 0,
      dropped33ms: 0,
      jankRatio: 0,
    });
  });

  test("ignores negative and non-finite intervals", () => {
    const s = summarizeFrames([-1, Number.NaN, 16, Number.POSITIVE_INFINITY]);
    expect(s.count).toBe(1);
    expect(s.max).toBe(16);
  });
});

describe("diffGeometryFindings", () => {
  test("splits two key lists into each side's own keys and the shared ones", () => {
    const diff = diffGeometryFindings(["edge@1280 a", "pad@1280 b", "pad@1280 b"], ["pad@1280 b", "gap@1280 c"]);
    expect(diff).toEqual({
      chromiumOnly: ["edge@1280 a"],
      webkitOnly: ["gap@1280 c"],
      shared: ["pad@1280 b"],
    });
  });

  test("reports nothing when both engines agree", () => {
    expect(diffGeometryFindings([], [])).toEqual({ chromiumOnly: [], webkitOnly: [], shared: [] });
  });
});

describe("diffElementMetrics", () => {
  test("matches identical landmarks", () => {
    const diffs = diffElementMetrics({ main: metrics() }, { main: metrics() }, 0);
    expect(diffs.length).toBeGreaterThan(0);
    expect(diffs.every((d) => d.match)).toBe(true);
  });

  test("tolerates geometry within the tolerance and flags it beyond", () => {
    const within = diffElementMetrics({ main: metrics() }, { main: metrics({ width: 321 }) }, 1);
    expect(within.find((d) => d.metric === "main.width")?.match).toBe(true);
    const beyond = diffElementMetrics({ main: metrics() }, { main: metrics({ width: 323 }) }, 1);
    const width = beyond.find((d) => d.metric === "main.width");
    expect(width?.match).toBe(false);
    expect(width?.delta).toBe(3);
  });

  test("compares type size exactly, ignoring tolerance", () => {
    const diffs = diffElementMetrics({ main: metrics() }, { main: metrics({ fontSize: 14.5 }) }, 10);
    expect(diffs.find((d) => d.metric === "main.fontSize")?.match).toBe(false);
  });

  test("flags a string difference such as a font fallback", () => {
    const diffs = diffElementMetrics({ main: metrics() }, { main: metrics({ fontFamily: "sans-serif" }) }, 0);
    const row = diffs.find((d) => d.metric === "main.fontFamily");
    expect(row?.match).toBe(false);
    expect(row?.chromium).toBe("Inter, sans-serif");
    expect(row?.webkit).toBe("sans-serif");
  });

  test("reports a landmark missing on one side as a mismatch and skips one missing on both", () => {
    const diffs = diffElementMetrics({ nav: metrics(), gone: null }, { nav: null, gone: null }, 0);
    expect(diffs).toEqual([{ metric: "nav.present", chromium: "yes", webkit: "no", delta: null, match: false }]);
  });
});

describe("describeDelta", () => {
  test("gives the difference and the ratio for numbers", () => {
    expect(describeDelta(100, 150)).toBe("+50 (×1.50)");
    expect(describeDelta(10, 4)).toBe("-6 (×0.40)");
  });

  test("gives no ratio when Chromium's value is zero", () => {
    expect(describeDelta(0, 3)).toBe("+3");
  });

  test("compares text and missing values", () => {
    expect(describeDelta("a", "a")).toBe("same");
    expect(describeDelta("a", "b")).toBe("differs");
    expect(describeDelta(null, null)).toBe("—");
  });

  test("leaves a row with a side that was not measured undescribed", () => {
    expect(describeDelta(133, null)).toBe("—");
    expect(describeDelta(null, 405)).toBe("—");
  });
});

describe("sameFamily", () => {
  test("ignores the quotes an engine drops from a font name", () => {
    expect(sameFamily(`"Segoe UI", system-ui`, "Segoe UI, system-ui")).toBe(true);
  });

  test("still flags a different font", () => {
    expect(sameFamily(`"Inter", sans-serif`, `"Segoe UI", sans-serif`)).toBe(false);
  });
});

describe("formatReport", () => {
  test("renders a side-by-side table with a delta column and notes", () => {
    const md = formatReport({
      title: "WebKitGTK parity",
      preamble: ["Viewport 1280×800"],
      sections: [
        {
          title: "Frames",
          rows: [
            { metric: "p95 (ms)", chromium: 16.7, webkit: 25 },
            { metric: "Font", chromium: "Inter", webkit: "a|b" },
          ],
          notes: ["Only WebKitGTK reports `edge`."],
        },
      ],
    });
    expect(md).toContain("# WebKitGTK parity");
    expect(md).toContain("- Viewport 1280×800");
    expect(md).toContain("| Metric | Chromium | WebKitGTK | Delta / Ratio |");
    expect(md).toContain("| p95 (ms) | 16.7 | 25 | +8.3 (×1.50) |");
    expect(md).toContain("| Font | Inter | a\\|b | differs |");
    expect(md).toContain("- Only WebKitGTK reports `edge`.");
  });

  test("says when a section has no rows", () => {
    const md = formatReport({ title: "T", sections: [{ title: "Empty", rows: [] }] });
    expect(md).toContain("_No rows._");
  });
});

describe("pixelDiffExpression", () => {
  test("is an invocation of the in-page function with both images as JSON strings", () => {
    const expression = pixelDiffExpression("AAA=", "BBB=");
    expect(expression.startsWith("(async function")).toBe(true);
    expect(expression.endsWith(`)("AAA=", "BBB=")`)).toBe(true);
  });
});
