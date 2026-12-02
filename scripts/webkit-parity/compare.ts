/**
 * Pure comparison for the parity report: frame timing, geometry findings, landmark metrics and the Markdown table.
 * The pixel diff is the one function that runs in a browser: it is handed to Chromium as an expression.
 */

// ---------------------------------------------------------------------------------------------------------------------
// Frame timing
// ---------------------------------------------------------------------------------------------------------------------

export interface FrameSummary {
  /** Frame intervals measured. */
  count: number;
  /** Frames per second over the measured time. */
  fps: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  /** Intervals longer than 20 ms (a frame missed at 60 Hz with some slack). */
  dropped20ms: number;
  /** Intervals longer than 33 ms (two frames missed at 60 Hz, or one at 30 Hz). */
  dropped33ms: number;
  /** Share of intervals longer than 33 ms, from 0 to 1. */
  jankRatio: number;
}

/** Nearest-rank percentile of an ascending list. `p` is from 0 to 100. */
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))] as number;
}

/** Summarizes the gaps, in milliseconds, between consecutive frames. */
export function summarizeFrames(deltasMs: number[]): FrameSummary {
  const sorted = deltasMs.filter((d) => Number.isFinite(d) && d >= 0).sort((a, b) => a - b);
  const count = sorted.length;
  const total = sorted.reduce((sum, d) => sum + d, 0);
  const dropped20ms = sorted.filter((d) => d > 20).length;
  const dropped33ms = sorted.filter((d) => d > 33).length;
  return {
    count,
    fps: total > 0 ? (count * 1000) / total : 0,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted.at(-1) ?? 0,
    dropped20ms,
    dropped33ms,
    jankRatio: count > 0 ? dropped33ms / count : 0,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Geometry findings
// ---------------------------------------------------------------------------------------------------------------------

export interface FindingDiff {
  chromiumOnly: string[];
  webkitOnly: string[];
  shared: string[];
}

/** Compares two lists of finding keys (`keyOf` in `scripts/geometry/check.ts`). Duplicates count once. */
export function diffGeometryFindings(chromiumKeys: string[], webkitKeys: string[]): FindingDiff {
  const chromium = new Set(chromiumKeys);
  const webkit = new Set(webkitKeys);
  const sorted = (keys: Iterable<string>) => [...keys].sort();
  return {
    chromiumOnly: sorted([...chromium].filter((k) => !webkit.has(k))),
    webkitOnly: sorted([...webkit].filter((k) => !chromium.has(k))),
    shared: sorted([...chromium].filter((k) => webkit.has(k))),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Element metrics
// ---------------------------------------------------------------------------------------------------------------------

/** What a landmark element reports, read the same way in both engines. */
export interface LandmarkMetrics {
  width: number;
  height: number;
  top: number;
  left: number;
  scrollWidth: number;
  clientWidth: number;
  scrollbarWidth: number;
  fontSize: number;
  lineHeight: number;
  fontFamily: string;
  fontWeight: string;
  color: string;
  backgroundColor: string;
  borderRadius: string;
  overflowX: string;
  overflowY: string;
}

/** The numeric fields that may differ by up to the tolerance: box geometry. */
const GEOMETRY_FIELDS = ["width", "height", "top", "left", "scrollWidth", "clientWidth", "scrollbarWidth"] as const;
/** Numeric fields compared exactly (within 0.01): type size and leading. */
const TYPE_FIELDS = ["fontSize", "lineHeight"] as const;
/** String fields compared exactly after trimming. */
const TEXT_FIELDS = [
  "fontFamily",
  "fontWeight",
  "color",
  "backgroundColor",
  "borderRadius",
  "overflowX",
  "overflowY",
] as const;

export interface MetricDiff {
  /** `landmark.metric`, such as `main.width`. */
  metric: string;
  chromium: string | number | null;
  webkit: string | number | null;
  /** WebKitGTK minus Chromium, for numbers. */
  delta: number | null;
  match: boolean;
}

/**
 * Compares each landmark both engines found. A landmark missing on one side is one mismatch (`present`), and a
 * landmark missing on both is not compared at all.
 */
export function diffElementMetrics(
  chromiumMetrics: Record<string, LandmarkMetrics | null>,
  webkitMetrics: Record<string, LandmarkMetrics | null>,
  tolerancePx: number,
): MetricDiff[] {
  const names = [...new Set([...Object.keys(chromiumMetrics), ...Object.keys(webkitMetrics)])].sort();
  const out: MetricDiff[] = [];
  for (const name of names) {
    const a = chromiumMetrics[name] ?? null;
    const b = webkitMetrics[name] ?? null;
    if (!a && !b) continue;
    if (!a || !b) {
      out.push({
        metric: `${name}.present`,
        chromium: a ? "yes" : "no",
        webkit: b ? "yes" : "no",
        delta: null,
        match: false,
      });
      continue;
    }
    for (const field of GEOMETRY_FIELDS) {
      const delta = b[field] - a[field];
      out.push({
        metric: `${name}.${field}`,
        chromium: a[field],
        webkit: b[field],
        delta,
        match: Math.abs(delta) <= tolerancePx,
      });
    }
    for (const field of TYPE_FIELDS) {
      const delta = b[field] - a[field];
      out.push({
        metric: `${name}.${field}`,
        chromium: a[field],
        webkit: b[field],
        delta,
        match: Math.abs(delta) <= 0.01,
      });
    }
    for (const field of TEXT_FIELDS) {
      const left = String(a[field]).trim();
      const right = String(b[field]).trim();
      const same = field === "fontFamily" ? sameFamily(left, right) : left === right;
      out.push({
        metric: `${name}.${field}`,
        chromium: left,
        webkit: right,
        delta: null,
        match: same,
      });
    }
  }
  return out;
}

/** One value a screen probe read: a number, a word (such as `unset` or `none`), or null where nothing was measured. */
export type ProbeValue = string | number | null;

/** Probe keys that are type size or leading: compared to 0.01 px, as `diffElementMetrics` compares them. */
const EXACT_PROBE = /(fontSize|lineHeight)$/;

/**
 * Compares the flat values a screen probe reads (the gutter, scrollbar edges, `user-select` on controls, formatting
 * landmarks). A key one engine measured and the other did not is a mismatch; a key neither measured is skipped.
 */
export function diffProbes(
  chromium: Record<string, ProbeValue>,
  webkit: Record<string, ProbeValue>,
  tolerancePx: number,
): MetricDiff[] {
  const keys = [...new Set([...Object.keys(chromium), ...Object.keys(webkit)])].sort();
  const out: MetricDiff[] = [];
  for (const key of keys) {
    const a = chromium[key] ?? null;
    const b = webkit[key] ?? null;
    if (a === null && b === null) continue;
    if (a === null || b === null) {
      out.push({ metric: key, chromium: a, webkit: b, delta: null, match: false });
    } else if (typeof a === "number" && typeof b === "number") {
      const delta = b - a;
      const tolerance = EXACT_PROBE.test(key) ? 0.01 : tolerancePx;
      out.push({ metric: key, chromium: a, webkit: b, delta, match: Math.abs(delta) <= tolerance });
    } else {
      const left = String(a).trim();
      const right = String(b).trim();
      out.push({ metric: key, chromium: left, webkit: right, delta: null, match: left === right });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------------------------------------------------

export type ReportValue = string | number | null;

export interface ReportRow {
  metric: string;
  chromium: ReportValue;
  webkit: ReportValue;
  /**
   * Whether the two sides agree once the comparison's own rules apply (a font stack without its quotes, a number
   * within tolerance). Set, it decides `same`/`differs` for text; unset, the raw values are compared.
   */
  match?: boolean;
}

/** One frame of a scroll benchmark where a visible row moved beyond what the scroll moved it. */
export interface JumpSample {
  /** Frame index within the run, counting from 0. */
  frame: number;
  /** The conversation list's `scrollTop` when the frame was read. */
  scrollTop: number;
  /** The scroll applied before the frame (the list moved this much). */
  deltaScroll: number;
  /** How far the worst row moved between the two frames. */
  rowDelta: number;
  /** The first 60 characters of that row's text, whitespace collapsed. */
  rowTextPreview: string;
}

/** A jump sample as one report line: where it happened, and what moved. */
export function formatJumpSample(sample: JumpSample): string {
  return `frame ${sample.frame}: scrollTop ${round(sample.scrollTop)}, scroll ${round(sample.deltaScroll)} px, row moved ${round(sample.rowDelta)} px, "${sample.rowTextPreview}"`;
}

export interface ReportSection {
  title: string;
  rows: ReportRow[];
  /** Plain sentences printed under the table, such as the findings only one engine reports. */
  notes?: string[];
}

export interface ParityResult {
  title: string;
  /** Lines printed under the title: the options the run used. */
  preamble?: string[];
  sections: ReportSection[];
}

/** `Delta / Ratio` for one row: the difference for numbers (and the ratio when Chromium's value is not zero). */
export function describeDelta(chromium: ReportValue, webkit: ReportValue): string {
  if (typeof chromium === "number" && typeof webkit === "number") {
    const delta = webkit - chromium;
    const sign = delta > 0 ? "+" : "";
    const ratio = chromium !== 0 ? ` (×${(webkit / chromium).toFixed(2)})` : "";
    return `${sign}${round(delta)}${ratio}`;
  }
  // A side that isn't there (a viewport an engine couldn't open at) is not compared at all.
  if (chromium === null || webkit === null) return "—";
  return chromium === webkit ? "same" : "differs";
}

/**
 * The delta cell of one report row. A row the comparison already judged (`match` set) says `same` or `differs` by that
 * judgment, so a text value that only differs in what the comparison ignores is `same`; numbers keep their delta.
 */
export function describeRow(row: ReportRow): string {
  const bothNumbers = typeof row.chromium === "number" && typeof row.webkit === "number";
  if (!bothNumbers && row.match !== undefined && row.chromium !== null && row.webkit !== null) {
    return row.match ? "same" : "differs";
  }
  return describeDelta(row.chromium, row.webkit);
}

/**
 * Two computed font stacks name the same fonts: WebKitGTK serializes `"Segoe UI"` without its quotes, and the quotes
 * are not a difference between the engines.
 */
export function sameFamily(a: string, b: string) {
  const bare = (value: string) => value.replace(/["']/g, "").replace(/\s+/g, " ").trim();
  return bare(a) === bare(b);
}

function round(value: number) {
  return Math.round(value * 100) / 100;
}

function cell(value: ReportValue) {
  if (value === null) return "—";
  if (typeof value === "number") return String(round(value));
  return value.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

/** A Markdown report: each section's side-by-side table, then its notes. */
export function formatReport(result: ParityResult): string {
  const lines = [`# ${result.title}`, ""];
  for (const line of result.preamble ?? []) lines.push(`- ${line}`);
  if (result.preamble?.length) lines.push("");
  for (const section of result.sections) {
    lines.push(`## ${section.title}`, "");
    if (section.rows.length === 0) {
      lines.push("_No rows._", "");
    } else {
      lines.push(
        "| Metric | Chromium | WebKitGTK | Delta / Ratio |",
        "| --- | ---: | ---: | ---: |",
        ...section.rows.map(
          (r) => `| ${cell(r.metric)} | ${cell(r.chromium)} | ${cell(r.webkit)} | ${cell(describeRow(r))} |`,
        ),
        "",
      );
    }
    for (const note of section.notes ?? []) lines.push(`- ${note}`);
    if (section.notes?.length) lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Pixel diff (runs inside Chromium)
// ---------------------------------------------------------------------------------------------------------------------

export interface PixelDiff {
  diffPixels: number;
  totalPixels: number;
  diffPercent: number;
  /** The diff picture: differing pixels in red, the rest faded to grey. Base64 PNG, no data-URL prefix. */
  diffPngBase64: string;
}

/**
 * Compares two base64 PNGs pixel by pixel. Written as a function so it can be stringified into a Chromium expression:
 * it must not refer to anything outside its own body. A size difference counts the pixels the smaller image lacks.
 */
export async function pixelDiffInPage(aBase64: string, bBase64: string): Promise<PixelDiff> {
  const load = async (base64: string) => {
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    return image;
  };
  const a = await load(aBase64);
  const b = await load(bBase64);
  const width = Math.max(a.naturalWidth, b.naturalWidth);
  const height = Math.max(a.naturalHeight, b.naturalHeight);
  const read = (image: HTMLImageElement) => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { willReadFrequently: true }) as CanvasRenderingContext2D;
    context.drawImage(image, 0, 0);
    return context.getImageData(0, 0, width, height).data;
  };
  const left = read(a);
  const right = read(b);
  const out = new ImageData(width, height);
  let diffPixels = 0;
  for (let i = 0; i < left.length; i += 4) {
    const same =
      left[i] === right[i] &&
      left[i + 1] === right[i + 1] &&
      left[i + 2] === right[i + 2] &&
      left[i + 3] === right[i + 3];
    if (same) {
      const grey = (left[i] as number) * 0.3 + (left[i + 1] as number) * 0.59 + (left[i + 2] as number) * 0.11;
      const faded = grey * 0.25 + 191;
      out.data[i] = faded;
      out.data[i + 1] = faded;
      out.data[i + 2] = faded;
      out.data[i + 3] = 255;
    } else {
      diffPixels += 1;
      out.data[i] = 255;
      out.data[i + 1] = 0;
      out.data[i + 2] = 0;
      out.data[i + 3] = 255;
    }
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  (canvas.getContext("2d") as CanvasRenderingContext2D).putImageData(out, 0, 0);
  const totalPixels = width * height;
  return {
    diffPixels,
    totalPixels,
    diffPercent: totalPixels > 0 ? (diffPixels / totalPixels) * 100 : 0,
    diffPngBase64: canvas.toDataURL("image/png").split(",")[1] as string,
  };
}

/** The expression a Chromium driver evaluates for `pixelDiffInPage`. */
export function pixelDiffExpression(aBase64: string, bBase64: string): string {
  return `(${pixelDiffInPage.toString()})(${JSON.stringify(aBase64)}, ${JSON.stringify(bBase64)})`;
}
