/**
 * Runs the agentes.chat layout and performance checks in Chromium and in WebKitGTK, and writes one report.
 *
 *   bun scripts/webkit-parity/run.ts [--mode geometry|app|all] [--runs 3] [--out <dir>] [--desktop-linux]
 *     [--theme light|dark] [--only-chromium | --only-webkit] [--states <dir>]
 *
 * - `geometry`: `scripts/geometry/rules.js` on `scripts/geometry/fixture.html` (and each `--states` fragment) at 1280×800,
 *   in both engines: findings, a screenshot each, and a pixel diff.
 * - `app`: the built web app (`apps/web/dist`) served by an in-memory test server with a seeded workspace. Each engine
 *   opens a channel, its thread and a DM at a desktop and a phone size: load timings, landmark metrics, formatting and
 *   control probes, findings and a screenshot per screen. A screen is captured only once its landmark is on the page
 *   and its fonts are painted; a page that ends somewhere else is an error. On the desktop, a long channel is scrolled
 *   up to its top and back (frame timing, the visible-row jump per frame and its worst frames), and a streaming text
 *   stress runs 120 frames.
 *
 * Theme and `--desktop-linux` are set before the app's own scripts run (a `<script>` at the top of each HTML page):
 * the app reads them at boot. Writes `report.json`, `report.md` and the PNGs to `--out`. Every browser and driver is
 * killed on exit, even on a signal.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { type Finding, keyOf } from "../geometry/check";
import {
  diffElementMetrics,
  diffGeometryFindings,
  diffProbes,
  type FrameSummary,
  formatJumpSample,
  formatReport,
  type JumpSample,
  type LandmarkMetrics,
  type ParityResult,
  type PixelDiff,
  type ProbeValue,
  pixelDiffExpression,
  type ReportRow,
  type ReportSection,
  summarizeFrames,
} from "./compare";
import { type BrowserDriver, type Engine, launchChromium, launchWebKit, reapAll, ViewportError } from "./drivers";

const ROOT = join(import.meta.dir, "../..");
const GEOMETRY_DIR = join(ROOT, "scripts/geometry");
const WEB_DIST = join(ROOT, "apps/web/dist");
const GEOMETRY_VIEWPORT = { width: 1280, height: 800 };
const APP_SIZES = [
  { name: "desktop", width: 1280, height: 800 },
  { name: "phone", width: 390, height: 844 },
] as const;
/** Rows of a landmark may differ by this much before they count as a mismatch. */
const TOLERANCE_PX = 1;
/** Elements the landmark comparison reads, by selector. A selector one engine can't find is a mismatch, not a crash. */
const LANDMARKS = ["main", "nav", "header", ".channel__messages", "textarea"];
/** A visible row that moved this many px beyond what the scroll moved it is a jump. */
const JUMP_PX = 1;
const STREAM_FRAMES = 120;
const SCROLL_STEP_PX = 120;
const SCROLL_FRAMES = 240;
const ENGINES: Engine[] = ["chromium", "webkit"];

interface Options {
  mode: "geometry" | "app" | "all";
  runs: number;
  out: string;
  desktopLinux: boolean;
  theme: "light" | "dark";
  engines: Engine[];
  states?: string;
}

const USAGE = `Usage: bun scripts/webkit-parity/run.ts [--mode geometry|app|all] [--runs 3] [--out <dir>]
  [--desktop-linux] [--theme light|dark] [--only-chromium | --only-webkit] [--states <dir>]`;

function parseArgs(argv: string[]): Options {
  const options: Options = {
    mode: "all",
    runs: 3,
    out: "/tmp/webkit-parity-report",
    desktopLinux: false,
    theme: "light",
    engines: ENGINES,
  };
  if (argv.includes("--only-chromium") && argv.includes("--only-webkit")) {
    throw new Error("--only-chromium and --only-webkit cannot be given together");
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    const value = () => {
      const next = argv[++i];
      if (next === undefined || next.startsWith("--")) throw new Error(`${arg} needs a value\n${USAGE}`);
      return next;
    };
    switch (arg) {
      case "--mode": {
        const mode = value();
        if (mode !== "geometry" && mode !== "app" && mode !== "all")
          throw new Error(`--mode ${mode}: use geometry, app or all`);
        options.mode = mode;
        break;
      }
      case "--runs": {
        const runs = Number(value());
        if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs needs a whole number of at least 1");
        options.runs = runs;
        break;
      }
      case "--out":
        options.out = value();
        break;
      case "--desktop-linux":
        options.desktopLinux = true;
        break;
      case "--theme": {
        const theme = value();
        if (theme !== "light" && theme !== "dark") throw new Error(`--theme ${theme}: use light or dark`);
        options.theme = theme;
        break;
      }
      case "--only-chromium":
        options.engines = ["chromium"];
        break;
      case "--only-webkit":
        options.engines = ["webkit"];
        break;
      case "--states":
        options.states = value();
        break;
      case "--help":
      case "-h":
        console.log(USAGE);
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown argument ${arg}\n${USAGE}`);
    }
  }
  return options;
}

// ---------------------------------------------------------------------------------------------------------------------
// Browser helpers shared by both modes
// ---------------------------------------------------------------------------------------------------------------------

async function withDriver<T>(engine: Engine, run: (driver: BrowserDriver) => Promise<T>): Promise<T> {
  const driver = engine === "chromium" ? await launchChromium() : await launchWebKit();
  try {
    return await run(driver);
  } finally {
    await driver.close();
  }
}

/**
 * Evaluates a function in the page: the function is stringified and called with JSON arguments, so it must not
 * refer to anything outside its own body.
 */
function inPage<A extends unknown[]>(fn: (...args: A) => unknown, ...args: A): string {
  return `(${fn.toString()})(${args.map((a) => JSON.stringify(a)).join(", ")})`;
}

/**
 * Waits until the page has stopped navigating: the document is loaded and its address is the same on two reads half a
 * second apart. The app moves itself after it loads (redirects, opening a thread), and a script in flight when that
 * happens never returns, so a measurement starts only after this.
 */
async function settleNavigation(driver: BrowserDriver) {
  let last: string | null = null;
  for (let attempt = 0; attempt < 40; attempt++) {
    const now = await driver.eval<string>("document.readyState === 'complete' ? location.href : ''").catch(() => null);
    if (now && now === last) return;
    last = now;
    await sleep(500);
  }
  throw new Error("the page kept navigating");
}

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

/** Installs `rules.js` in the page. Its `window.geometry` runs its checks. */
async function injectRules(driver: BrowserDriver, source: string) {
  const ok = await driver.eval<boolean>(`(() => {
    const s = document.createElement("script");
    s.textContent = ${JSON.stringify(source)};
    document.documentElement.appendChild(s);
    return typeof window.geometry === "object";
  })()`);
  if (!ok) throw new Error("rules.js did not define window.geometry");
}

/** Resolves once the page has stopped changing (no DOM mutation for `quietMs`), or at `maxMs`. */
async function settleInPage(quietMs: number, maxMs: number) {
  const start = performance.now();
  let last = performance.now();
  const observer = new MutationObserver(() => {
    last = performance.now();
  });
  observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  try {
    while (performance.now() - start < maxMs) {
      await new Promise((ok) => setTimeout(ok, 50));
      if (performance.now() - last >= quietMs) break;
    }
    return Math.round(performance.now() - start);
  } finally {
    observer.disconnect();
  }
}

/** Resolves true once `selector` is on the page, or false at `maxMs`: the app mounts its lists after its data arrives. */
async function waitForInPage(selector: string, maxMs: number) {
  const start = performance.now();
  while (performance.now() - start < maxMs) {
    if (document.querySelector(selector)) return true;
    await new Promise((ok) => setTimeout(ok, 50));
  }
  return false;
}

/** Resolves once the fonts are loaded and two frames are painted: the screen is what a person would see now. */
async function paintedInPage() {
  await document.fonts.ready;
  await new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => ok(true))));
  return true;
}

/**
 * The gutter, scrollbars, `user-select` and formatting values the parity report compares. Each key reads as null where
 * its element is not on the page, so a control one engine lacks is a mismatch and one neither has is skipped.
 */
function controlsInPage() {
  const out: Record<string, number | string | null> = {};
  out["html.gutter"] = document.documentElement.dataset.gutter ?? "unset";
  // A list's scrollbar: its width, and where it starts (the list's content edge plus the left border, in viewport px).
  for (const [name, selector] of [
    ["sidebar", ".sidebar__scroll"],
    ["messages", ".channel__messages"],
  ] as const) {
    const el = document.querySelector(selector);
    if (!(el instanceof HTMLElement)) {
      out[`${name}.scrollbarWidth`] = null;
      out[`${name}.scrollbarLeft`] = null;
      continue;
    }
    const cs = getComputedStyle(el);
    const borderLeft = parseFloat(cs.borderLeftWidth) || 0;
    const borderRight = parseFloat(cs.borderRightWidth) || 0;
    out[`${name}.scrollbarWidth`] = Math.max(0, el.offsetWidth - el.clientWidth - borderLeft - borderRight);
    out[`${name}.scrollbarLeft`] = el.getBoundingClientRect().left + borderLeft + el.clientWidth;
  }
  // Controls that are not text: a selection there is a difference between the engines' defaults.
  for (const selector of [".titlebar", ".artifact-ln", ".agp-badge", ".file-summary", "summary"]) {
    const el = document.querySelector(selector);
    if (!el) {
      out[`userSelect ${selector}`] = null;
      continue;
    }
    const cs = getComputedStyle(el);
    out[`userSelect ${selector}`] = cs.userSelect || cs.webkitUserSelect || "";
  }
  // Formatting landmarks: type size, leading, weight and the box height of the element.
  for (const [name, selector] of [
    ["md h2", ".md h2"],
    ["md p", ".md p"],
    ["md code block", ".md__code"],
    ["md table", ".md__table"],
    ["button", ".ac-btn"],
    ["input", "input:not([type=hidden]):not([type=checkbox]):not([type=file])"],
    ["composer textarea", ".ac-composer textarea"],
  ] as const) {
    const el = document.querySelector(selector);
    if (!(el instanceof HTMLElement)) {
      out[`${name}.fontSize`] = null;
      out[`${name}.lineHeight`] = null;
      out[`${name}.fontWeight`] = null;
      out[`${name}.height`] = null;
      continue;
    }
    const cs = getComputedStyle(el);
    const lineHeight = parseFloat(cs.lineHeight);
    out[`${name}.fontSize`] = parseFloat(cs.fontSize);
    out[`${name}.lineHeight`] = Number.isNaN(lineHeight) ? 0 : lineHeight;
    out[`${name}.fontWeight`] = cs.fontWeight;
    out[`${name}.height`] = el.getBoundingClientRect().height;
  }
  return out;
}

/**
 * Runs before the app's own script in each HTML page the harness serves: the theme the app reads from its storage,
 * and with `--desktop-linux` the desktop marker the app reads once at boot (`window.__agentesDesktop`, lib/desktop.ts).
 * Set after the app has booted, neither reaches the app's first mount, so the page gets them first.
 */
function bootScript(options: Options) {
  const lines = [`try { localStorage.setItem("agentes.theme", ${JSON.stringify(options.theme)}); } catch {}`];
  if (options.desktopLinux) lines.push(`window.__agentesDesktop = { platform: "linux", renderer: "gpu" };`);
  return lines.join("\n");
}

/** Puts `script` first in an HTML page's `<head>`. Other responses pass through unchanged. */
async function withBootScript(response: Response | Promise<Response>, script: string): Promise<Response> {
  const res = await response;
  if (!res.headers.get("content-type")?.startsWith("text/html")) return res;
  // `<head` followed by a space or `>` only: `<header>` in the body is not the head.
  const html = (await res.text()).replace(/<head(\s[^>]*)?>/i, (open) => `${open}<script>${script}</script>`);
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return new Response(html, { status: res.status, statusText: res.statusText, headers });
}

/** The page's own load timings. LCP is absent where the engine doesn't report it. */
function loadMetricsInPage() {
  const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  const paint = performance.getEntriesByName("first-contentful-paint")[0];
  const lcp = performance.getEntriesByType("largest-contentful-paint");
  return {
    loadMs: nav && nav.loadEventEnd > 0 ? Math.round(nav.loadEventEnd) : null,
    fcpMs: paint ? Math.round(paint.startTime) : null,
    lcpMs: lcp.length > 0 ? Math.round((lcp[lcp.length - 1] as PerformanceEntry).startTime) : null,
  };
}

/** Each landmark's box and computed style, read the same way in both engines. */
function landmarksInPage(selectors: string[]) {
  const out: Record<string, unknown> = {};
  for (const selector of selectors) {
    const el = document.querySelector(selector);
    if (!(el instanceof HTMLElement)) {
      out[selector] = null;
      continue;
    }
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    const border = (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.borderRightWidth) || 0);
    const lineHeight = parseFloat(cs.lineHeight);
    out[selector] = {
      width: r.width,
      height: r.height,
      top: r.top,
      left: r.left,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      scrollbarWidth: Math.max(0, el.offsetWidth - el.clientWidth - border),
      fontSize: parseFloat(cs.fontSize),
      // `normal` has no pixel value: it reads as 0 on both sides, so it can only match another `normal`.
      lineHeight: Number.isNaN(lineHeight) ? 0 : lineHeight,
      fontFamily: cs.fontFamily,
      fontWeight: cs.fontWeight,
      color: cs.color,
      backgroundColor: cs.backgroundColor,
      borderRadius: cs.borderRadius,
      overflowX: cs.overflowX,
      overflowY: cs.overflowY,
    };
  }
  return out;
}

/**
 * Scrolls the conversation's list a step a frame (up with `direction` 1, down with -1) until `stop` says so, and
 * measures each frame: the gap to the next frame, and how far the rows on screen moved beyond what the scroll moved
 * them. A browser that keeps the reader's place when older messages land above (scroll anchoring) moves nothing;
 * one that doesn't moves every row by the new height.
 */
async function scrollInPage(step: number, frames: number, jumpPx: number) {
  const list = document.querySelector(".channel__messages") as HTMLElement | null;
  if (!list) return { error: "no .channel__messages on the page" };
  const frame = () => new Promise<number>((ok) => requestAnimationFrame((t) => ok(t)));
  const rowsNow = () => {
    const box = list.getBoundingClientRect();
    const rows = new Map<Element, number>();
    for (const row of Array.from(list.children)) {
      const r = row.getBoundingClientRect();
      if (r.height <= 0 || r.bottom < box.top || r.top > box.bottom) continue;
      rows.set(row, r.top);
    }
    return rows;
  };
  const messages = () => list.querySelectorAll(".ac-msg").length;
  const messagesBefore = messages();
  const deltas: number[] = [];
  const jumps: number[] = [];
  // The three frames where the visible rows moved most beyond the scroll, worst first.
  const worstFrames: (JumpSample & { off: number })[] = [];
  let frameIndex = 0;
  let prependFrames = 0;
  let lastCount = messagesBefore;
  let stamp: number | null = null;
  let previous = rowsNow();
  let expected = 0;
  let reachedTop = false;

  const run = async (direction: 1 | -1, limit: number) => {
    let idle = 0;
    for (let f = 0; f < limit; f++) {
      const now = await frame();
      if (stamp !== null) deltas.push(now - stamp);
      stamp = now;
      const rows = rowsNow();
      let worst = 0;
      let worstRow: Element | null = null;
      let worstMove = 0;
      for (const [row, top] of rows) {
        const before = previous.get(row);
        if (before === undefined) continue;
        const off = Math.abs(top - before - expected);
        if (off > worst) {
          worst = off;
          worstRow = row;
          worstMove = top - before;
        }
      }
      if (previous.size > 0) jumps.push(worst);
      if (worstRow && worst > jumpPx) {
        worstFrames.push({
          frame: frameIndex,
          scrollTop: list.scrollTop,
          deltaScroll: expected,
          rowDelta: worstMove,
          rowTextPreview: (worstRow.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 60),
          off: worst,
        });
        worstFrames.sort((a, b) => b.off - a.off);
        worstFrames.length = Math.min(worstFrames.length, 3);
      }
      frameIndex += 1;
      previous = rows;
      const count = messages();
      if (count !== lastCount) {
        prependFrames += 1;
        lastCount = count;
        idle = 0;
      } else {
        idle += 1;
      }
      const at = list.scrollTop;
      const target = Math.min(list.scrollHeight - list.clientHeight, Math.max(0, at - direction * step));
      list.scrollTop = target;
      expected = at - target;
      if (direction === 1 && target === 0) reachedTop = true;
      // Up: done once the top is reached and no older messages came for a while. Down: done once it can't move.
      if (direction === 1 && target === 0 && idle >= 15) break;
      if (direction === -1 && expected === 0 && idle >= 5) break;
    }
  };
  await run(1, frames);
  await run(-1, frames);
  return {
    deltas,
    jumps,
    jumpSamples: worstFrames.map(({ off, ...sample }) => sample),
    prependFrames,
    messagesBefore,
    messagesAfter: messages(),
    reachedTop,
  };
}

/** Appends a token to the newest message each frame, as a reply streams in, and records each frame's gap. */
async function streamInPage(frames: number) {
  const list = document.querySelector(".channel__messages");
  const messages = list ? list.querySelectorAll(".ac-msg") : [];
  const last = messages[messages.length - 1] as HTMLElement | undefined;
  if (!last) return { error: "no message to stream into" };
  const target = (last.querySelector("p") as HTMLElement | null) ?? last;
  const frame = () => new Promise<number>((ok) => requestAnimationFrame((t) => ok(t)));
  const deltas: number[] = [];
  let stamp: number | null = null;
  for (let f = 0; f < frames; f++) {
    const now = await frame();
    if (stamp !== null) deltas.push(now - stamp);
    stamp = now;
    target.appendChild(document.createTextNode(` token${f}`));
  }
  return { deltas };
}

// ---------------------------------------------------------------------------------------------------------------------
// Geometry mode
// ---------------------------------------------------------------------------------------------------------------------

interface GeometryEngine {
  keys: string[];
  findings: number;
  stable: boolean;
  screenshot: Buffer;
  /** Keys from `--states` fragments, prefixed by their file name. */
  stateKeys: string[];
}

async function runGeometry(options: Options): Promise<Record<string, GeometryEngine>> {
  const fixture = pathToFileURL(join(GEOMETRY_DIR, "fixture.html")).href;
  const rules = readFileSync(join(GEOMETRY_DIR, "rules.js"), "utf8");
  const states = options.states
    ? readdirSync(options.states)
        .filter((f) => f.endsWith(".html"))
        .sort()
        .map((f) => join(options.states as string, f))
    : [];
  const out: Record<string, GeometryEngine> = {};
  for (const engine of options.engines) {
    console.log(`geometry: ${engine}`);
    out[engine] = await withDriver(engine, async (driver) => {
      await driver.setViewport(GEOMETRY_VIEWPORT.width, GEOMETRY_VIEWPORT.height);
      await driver.goto(fixture);
      await injectRules(driver, rules);
      const runs: string[][] = [];
      let first: Finding[] = [];
      for (let r = 0; r < options.runs; r++) {
        const findings = await driver.eval<Finding[]>("window.geometry.detect()");
        if (r === 0) first = findings;
        runs.push(findings.map((f) => keyOf(f, GEOMETRY_VIEWPORT.width)).sort());
      }
      const screenshot = await driver.screenshot();
      const stateKeys: string[] = [];
      for (const file of states) {
        await driver.eval(`window.geometry.load(${JSON.stringify(readFileSync(file, "utf8"))})`);
        const found = await driver.eval<Finding[]>("window.geometry.detect()");
        stateKeys.push(...found.map((f) => `${basename(file)} ${keyOf(f, GEOMETRY_VIEWPORT.width)}`));
      }
      const keys = runs[0] ?? [];
      return {
        keys,
        findings: first.length,
        stable: runs.every((k) => k.join("\n") === keys.join("\n")),
        screenshot,
        stateKeys,
      };
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// App mode
// ---------------------------------------------------------------------------------------------------------------------

interface AppScreen {
  size: string;
  screen: string;
  loadMs: number | null;
  fcpMs: number | null;
  lcpMs: number | null;
  landmarks: Record<string, LandmarkMetrics | null>;
  /** The controls and formatting values `controlsInPage` read. */
  probes: Record<string, ProbeValue>;
  findings: string[];
  screenshot: Buffer;
}

interface ScrollRun {
  frames: FrameSummary;
  jumpPx: number;
  jumpFrames: number;
  prependFrames: number;
  reachedTop: boolean;
  /** The worst frames of the run, worst first (at most three). */
  jumpSamples: JumpSample[];
}

interface Bench {
  scroll: ScrollRun[];
  stream: FrameSummary[];
}

interface AppEngine {
  screens: AppScreen[];
  /** Sizes this engine could not open at: its window was bigger than the size asked for. */
  unsized: string[];
  bench: Bench;
}

/** The median of a list of numbers (0 for none). */
function medianOf(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length === 0) return 0;
  return sorted.length % 2 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

/** The median of each field across the runs' summaries. */
function medianSummary(summaries: FrameSummary[]): FrameSummary {
  const pick = (field: keyof FrameSummary) => medianOf(summaries.map((s) => s[field]));
  return {
    count: pick("count"),
    fps: pick("fps"),
    p50: pick("p50"),
    p95: pick("p95"),
    p99: pick("p99"),
    max: pick("max"),
    dropped20ms: pick("dropped20ms"),
    dropped33ms: pick("dropped33ms"),
    jankRatio: pick("jankRatio"),
  };
}

function summarizeBench(raw: {
  deltas: number[];
  jumps: number[];
  jumpSamples: JumpSample[];
  prependFrames: number;
  reachedTop: boolean;
}): ScrollRun {
  return {
    frames: summarizeFrames(raw.deltas),
    jumpPx: raw.jumps.length ? Math.max(...raw.jumps) : 0,
    jumpFrames: raw.jumps.filter((j) => j > JUMP_PX).length,
    prependFrames: raw.prependFrames,
    reachedTop: raw.reachedTop,
    jumpSamples: raw.jumpSamples,
  };
}

/**
 * Waits until a screen is the one asked for: its landmark is on the page, the app has settled, and the fonts and two
 * frames are painted. A page that ends somewhere else (the app redirecting a channel to Home, say) is an error, never
 * a screenshot of the wrong screen.
 */
async function reachScreen(driver: BrowserDriver, engine: Engine, label: string, landmark: string) {
  const found = await driver.eval<boolean>(inPage(waitForInPage, landmark, 15_000));
  if (!found) {
    const at = await driver.eval<string>("location.pathname").catch(() => "unknown");
    throw new Error(`${engine} ${label}: the page never showed ${landmark} (it ended at ${at})`);
  }
  await driver.eval(inPage(settleInPage, 800, 15_000));
  await driver.eval(inPage(paintedInPage));
}

/**
 * The boot-time settings reached the app: the theme it read from storage, and with `--desktop-linux` the desktop
 * platform it read at mount. A page without them would be measured as the wrong app, so it is an error.
 */
async function checkBoot(driver: BrowserDriver, engine: Engine, options: Options) {
  const boot = await driver.eval<{ theme: string | undefined; desktop: string | undefined }>(
    "({ theme: document.documentElement.dataset.theme, desktop: document.documentElement.dataset.desktop })",
  );
  if (boot.theme !== options.theme) {
    throw new Error(`${engine}: the page is in theme "${boot.theme}", not "${options.theme}"`);
  }
  if (options.desktopLinux && boot.desktop !== "linux") {
    throw new Error(`${engine}: the page did not take the desktop platform (data-desktop is "${boot.desktop}")`);
  }
}

interface Seeded {
  orgId: string;
  channelId: string;
  longChannelId: string;
  ninaId: string;
  cookie: string;
}

async function runAppEngine(
  engine: Engine,
  options: Options,
  origin: string,
  ids: Seeded,
  screensDir: string,
  rules: string,
): Promise<AppEngine> {
  console.log(`app: ${engine}`);
  return withDriver(engine, async (driver) => {
    await driver.setViewport(APP_SIZES[0].width, APP_SIZES[0].height);
    // Load a scriptless page on the origin to attach session cookies without booting the SPA router on `/`.
    await driver.goto(`${origin}/__parity-blank`);
    for (const pair of ids.cookie.split("; ").filter((p) => p.includes("="))) {
      const at = pair.indexOf("=");
      await driver.setCookie({ name: pair.slice(0, at), value: pair.slice(at + 1), url: origin });
    }

    const channel = `${origin}/org/${ids.orgId}/c/${ids.channelId}`;
    const screens: { name: string; path: string; thread?: boolean }[] = [
      { name: "channel", path: channel },
      { name: "thread", path: channel, thread: true },
      { name: "dm", path: `${origin}/org/${ids.orgId}/dm/agent/${ids.ninaId}` },
    ];
    const out: AppScreen[] = [];
    const unsized: string[] = [];
    for (const size of APP_SIZES) {
      try {
        await driver.setViewport(size.width, size.height);
      } catch (error) {
        if (!(error instanceof ViewportError)) throw error;
        unsized.push(
          `${size.name} (${size.width}×${size.height}) is not compared: ${engine} opened at ${error.achieved.width}×${error.achieved.height}, its smallest window`,
        );
        continue;
      }
      for (const screen of screens) {
        await driver.goto(screen.path);
        await settleNavigation(driver);
        await reachScreen(driver, engine, `${size.name} ${screen.name}`, ".channel__messages");
        if (screen.thread) {
          const opened = await driver.eval<boolean>(
            `(() => { const el = document.querySelector(".thread-line"); if (el) el.click(); return !!el; })()`,
          );
          if (!opened) throw new Error(`${engine} ${size.name} ${screen.name}: no thread line to open`);
          await settleNavigation(driver);
          await reachScreen(driver, engine, `${size.name} ${screen.name}`, ".thread-panel__chat");
        }
        await checkBoot(driver, engine, options);
        const load = await driver.eval<{ loadMs: number | null; fcpMs: number | null; lcpMs: number | null }>(
          inPage(loadMetricsInPage),
        );
        const landmarks = await driver.eval<Record<string, LandmarkMetrics | null>>(inPage(landmarksInPage, LANDMARKS));
        const probes = await driver.eval<Record<string, ProbeValue>>(inPage(controlsInPage));
        await injectRules(driver, rules);
        const findings = (await driver.eval<Finding[]>("window.geometry.detect()")).map((f) => keyOf(f, size.width));
        const screenshot = await driver.screenshot();
        writeFileSync(join(screensDir, `${engine}-${size.name}-${screen.name}.png`), screenshot);
        out.push({
          size: size.name,
          screen: screen.name,
          ...load,
          landmarks,
          probes,
          findings: findings.sort(),
          screenshot,
        });
      }
    }

    // Benchmarks run on the desktop, each `runs` times; the report takes the median.
    await driver.setViewport(APP_SIZES[0].width, APP_SIZES[0].height);
    const scroll: Bench["scroll"] = [];
    const stream: FrameSummary[] = [];
    for (let r = 0; r < options.runs; r++) {
      await driver.goto(`${origin}/org/${ids.orgId}/c/${ids.longChannelId}`);
      await settleNavigation(driver);
      await driver.eval(inPage(waitForInPage, ".channel__messages .ac-msg", 15_000));
      await driver.eval(inPage(settleInPage, 800, 15_000));
      const raw = await driver.eval<
        | { error: string }
        | {
            deltas: number[];
            jumps: number[];
            jumpSamples: JumpSample[];
            prependFrames: number;
            reachedTop: boolean;
          }
      >(inPage(scrollInPage, SCROLL_STEP_PX, SCROLL_FRAMES, JUMP_PX));
      if ("error" in raw) throw new Error(`${engine} scroll: ${raw.error}`);
      scroll.push(summarizeBench(raw));

      await driver.goto(`${origin}/org/${ids.orgId}/c/${ids.channelId}`);
      await settleNavigation(driver);
      await driver.eval(inPage(waitForInPage, ".channel__messages .ac-msg", 15_000));
      await driver.eval(inPage(settleInPage, 800, 15_000));
      const streamed = await driver.eval<{ error: string } | { deltas: number[] }>(inPage(streamInPage, STREAM_FRAMES));
      if ("error" in streamed) throw new Error(`${engine} streaming: ${streamed.error}`);
      stream.push(summarizeFrames(streamed.deltas));
    }
    return { screens: out, unsized, bench: { scroll, stream } };
  });
}

async function runApp(options: Options, screensDir: string): Promise<Record<string, AppEngine>> {
  const { createTestServer } = await import("../../apps/server/test/harness");
  const { seed } = await import("../../apps/server/test/shifts-seed");
  const port = freePort();
  const origin = `http://localhost:${port}`;
  const t = await createTestServer({ webDir: WEB_DIST, signedBlobs: false, env: { PUBLIC_URL: origin } });
  const boot = bootScript(options);
  const server = Bun.serve({
    port,
    hostname: "127.0.0.1",
    fetch: (req, srv) => {
      if (new URL(req.url).pathname === "/__parity-blank") {
        return new Response("<!doctype html><title>parity</title>", { headers: { "content-type": "text/html" } });
      }
      return t.realtime.fetch(req, srv, (r) => withBootScript(t.app.fetch(r), boot));
    },
    websocket: t.realtime.websocket,
  });
  try {
    const ids = (await seed(t, origin)) as Seeded;
    const rules = readFileSync(join(GEOMETRY_DIR, "rules.js"), "utf8");
    const out: Record<string, AppEngine> = {};
    for (const engine of options.engines) {
      out[engine] = await runAppEngine(engine, options, origin, ids, screensDir, rules);
    }
    return out;
  } finally {
    server.stop(true);
    await t.close();
  }
}

/** A free TCP port on loopback. */
function freePort() {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);
  return port;
}

// ---------------------------------------------------------------------------------------------------------------------
// Pixel diffs and the report
// ---------------------------------------------------------------------------------------------------------------------

const MAX_NOTES = 20;

function notesFor(label: string, only: string[]) {
  if (only.length === 0) return [];
  const shown = only.slice(0, MAX_NOTES).map((k) => `\`${k}\``);
  const more = only.length > MAX_NOTES ? ` and ${only.length - MAX_NOTES} more` : "";
  return [`${label}: ${shown.join(", ")}${more}`];
}

function singleEngine(options: Options) {
  return options.engines.length < 2;
}

function buildSections(
  options: Options,
  geometry: Record<string, GeometryEngine> | undefined,
  app: Record<string, AppEngine> | undefined,
  diffs: { label: string; diff: PixelDiff }[],
  findingsSplit: {
    geometry?: ReturnType<typeof diffGeometryFindings>;
    states?: ReturnType<typeof diffGeometryFindings>;
  },
  landmarkDiffs: { label: string; rows: ReportRow[] }[],
): ReportSection[] {
  const sections: ReportSection[] = [];
  const both = (get: (e: Engine) => ReportRow["chromium"]) => ({
    chromium: options.engines.includes("chromium") ? get("chromium") : null,
    webkit: options.engines.includes("webkit") ? get("webkit") : null,
  });

  if (geometry) {
    sections.push({
      title: "Geometry findings (fixture at 1280×800)",
      rows: [
        {
          metric: "findings",
          ...both((e) => geometry[e]?.findings ?? null),
        },
        {
          metric: "stable across runs",
          ...both((e) => (geometry[e] ? (geometry[e]?.stable ? "yes" : "no") : null)),
        },
        {
          metric: "states findings",
          ...both((e) => (geometry[e] ? (geometry[e]?.stateKeys.length ?? null) : null)),
        },
      ],
      notes: [
        ...(findingsSplit.geometry
          ? [
              ...notesFor("Only Chromium reports", findingsSplit.geometry.chromiumOnly),
              ...notesFor("Only WebKitGTK reports", findingsSplit.geometry.webkitOnly),
              `Shared findings: ${findingsSplit.geometry.shared.length}`,
            ]
          : []),
        ...(findingsSplit.states
          ? [
              ...notesFor("States: only Chromium reports", findingsSplit.states.chromiumOnly),
              ...notesFor("States: only WebKitGTK reports", findingsSplit.states.webkitOnly),
            ]
          : []),
      ],
    });
  }

  if (app) {
    const loads: ReportRow[] = [];
    const findingRows: ReportRow[] = [];
    const findingNotes: string[] = [];
    for (const size of APP_SIZES) {
      for (const screen of ["channel", "thread", "dm"]) {
        const at = (e: Engine) => app[e]?.screens.find((s) => s.size === size.name && s.screen === screen);
        for (const metric of ["loadMs", "fcpMs", "lcpMs"] as const) {
          loads.push({
            metric: `${size.name} ${screen} ${metric}`,
            ...both((e) => at(e)?.[metric] ?? null),
          });
        }
        findingRows.push({
          metric: `${size.name} ${screen} findings`,
          ...both((e) => at(e)?.findings.length ?? null),
        });
        const chromium = at("chromium")?.findings ?? [];
        const webkit = at("webkit")?.findings ?? [];
        if (options.engines.length === 2) {
          const split = diffGeometryFindings(chromium, webkit);
          findingNotes.push(
            ...notesFor(`${size.name} ${screen}: only Chromium`, split.chromiumOnly),
            ...notesFor(`${size.name} ${screen}: only WebKitGTK`, split.webkitOnly),
          );
        }
      }
    }
    sections.push({ title: "Initial load (ms)", rows: loads });
    sections.push({ title: "Findings per screen", rows: findingRows, notes: findingNotes });

    const benchRows = (label: string, benchOf: (e: Engine) => FrameSummary | undefined) => {
      const pick = (e: Engine, field: keyof FrameSummary) => benchOf(e)?.[field] ?? null;
      return (["count", "p50", "p95", "p99", "max", "dropped20ms", "dropped33ms", "jankRatio"] as const).map(
        (field) => ({
          metric: `${label} ${field}`,
          ...both((e) => pick(e, field)),
        }),
      );
    };
    const scrollRows: ReportRow[] = [];
    for (const field of ["jumpPx", "jumpFrames", "prependFrames"] as const) {
      scrollRows.push({
        metric: `scroll ${field}`,
        ...both((e) => {
          const runs = app[e]?.bench.scroll;
          return runs?.length ? medianOf(runs.map((s) => s[field])) : null;
        }),
      });
    }
    scrollRows.push(
      ...benchRows("scroll frame", (e) => {
        const first = app[e]?.bench.scroll;
        return first?.length ? medianSummary(first.map((s) => s.frames)) : undefined;
      }),
    );
    // The worst frames come from the run with the largest jump, so each line is one real frame a person would see.
    const worstFrameNotes = options.engines.flatMap((e) => {
      const runs = app[e]?.bench.scroll ?? [];
      const worst = runs.reduce<ScrollRun | undefined>(
        (best, s) => (!best || s.jumpPx > best.jumpPx ? s : best),
        undefined,
      );
      const name = e === "chromium" ? "Chromium" : "WebKitGTK";
      return (worst?.jumpSamples ?? []).map((sample) => `${name} worst ${formatJumpSample(sample)}`);
    });
    sections.push({
      title: "Scrolling a long channel (desktop, median of runs)",
      rows: scrollRows,
      notes: [
        "Jump: a visible row that moved beyond what the scroll moved it, in px (the worst frame of the run).",
        "Dropped: frame gaps longer than 20 ms and 33 ms.",
        ...worstFrameNotes,
      ],
    });
    sections.push({
      title: "Streaming text (desktop, median of runs)",
      rows: benchRows("stream", (e) => {
        const runs = app[e]?.bench.stream;
        return runs?.length ? medianSummary(runs) : undefined;
      }),
    });
    for (const { label, rows } of landmarkDiffs) {
      sections.push({ title: `Landmarks and controls ${label}`, rows });
    }
  }
  if (diffs.length > 0) {
    // A pixel diff compares the two engines' pictures, so its values sit under WebKitGTK and the Chromium column is empty.
    sections.push({
      title: "Pixel diff (WebKitGTK against Chromium)",
      rows: diffs.flatMap(({ label, diff }) => [
        { metric: `${label}: differing pixels`, chromium: null, webkit: diff.diffPixels },
        { metric: `${label}: differing share`, chromium: null, webkit: `${diff.diffPercent.toFixed(3)}%` },
      ]),
      notes: ["Diff pictures are saved next to the screenshots (`geometry-diff.png`, `screens/diff-*.png`)."],
    });
  }
  return sections;
}

// ---------------------------------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------------------------------

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.mode !== "geometry" && !existsSync(join(WEB_DIST, "index.html"))) {
    throw new Error(
      `${join(WEB_DIST, "index.html")} is missing: build the web app first (bun run --filter @agenteschat/web build)`,
    );
  }
  mkdirSync(options.out, { recursive: true });
  const screensDir = join(options.out, "screens");
  mkdirSync(screensDir, { recursive: true });
  if (options.states && !existsSync(options.states)) throw new Error(`--states ${options.states} does not exist`);

  const geometry = options.mode === "app" ? undefined : await runGeometry(options);
  const app = options.mode === "geometry" ? undefined : await runApp(options, screensDir);

  // Pixel diffs run in Chromium, and only when both engines have a picture of the same thing.
  const diffs: { label: string; diff: PixelDiff }[] = [];
  const pairs: { label: string; a: Buffer; b: Buffer; file: string }[] = [];
  if (geometry && options.engines.length === 2) {
    pairs.push({
      label: "geometry fixture",
      a: geometry.chromium?.screenshot as Buffer,
      b: geometry.webkit?.screenshot as Buffer,
      file: "geometry-diff.png",
    });
  }
  if (app && options.engines.length === 2) {
    for (const size of APP_SIZES) {
      for (const screen of ["channel", "thread", "dm"]) {
        const at = (e: Engine) => app[e]?.screens.find((s) => s.size === size.name && s.screen === screen);
        const a = at("chromium");
        const b = at("webkit");
        if (a && b) {
          pairs.push({
            label: `${size.name} ${screen}`,
            a: a.screenshot,
            b: b.screenshot,
            file: join("screens", `diff-${size.name}-${screen}.png`),
          });
        }
      }
    }
  }
  if (pairs.length > 0) {
    await withDriver("chromium", async (host) => {
      for (const pair of pairs) {
        const diff = await host.eval<PixelDiff>(
          pixelDiffExpression(pair.a.toString("base64"), pair.b.toString("base64")),
        );
        writeFileSync(join(options.out, pair.file), Buffer.from(diff.diffPngBase64, "base64"));
        diffs.push({ label: pair.label, diff });
      }
    });
  }

  // Geometry and screenshots saved as PNG files, and the landmark comparison per screen.
  if (geometry) {
    for (const engine of options.engines) {
      writeFileSync(join(options.out, `geometry-${engine}.png`), geometry[engine]?.screenshot as Buffer);
    }
  }
  const landmarkDiffs: { label: string; rows: ReportRow[] }[] = [];
  if (app && options.engines.length === 2) {
    for (const size of APP_SIZES) {
      for (const screen of ["channel", "thread", "dm"]) {
        const at = (e: Engine) => app[e]?.screens.find((s) => s.size === size.name && s.screen === screen);
        const a = at("chromium");
        const b = at("webkit");
        if (!a || !b) continue;
        const rows: ReportRow[] = [
          ...diffElementMetrics(a.landmarks, b.landmarks, TOLERANCE_PX),
          ...diffProbes(a.probes, b.probes, TOLERANCE_PX),
        ].map((d) => ({ metric: d.metric, chromium: d.chromium, webkit: d.webkit, match: d.match }));
        landmarkDiffs.push({ label: `${size.name} ${screen}`, rows });
      }
    }
  }

  const findingsSplit: {
    geometry?: ReturnType<typeof diffGeometryFindings>;
    states?: ReturnType<typeof diffGeometryFindings>;
  } = {};
  if (geometry && options.engines.length === 2) {
    const c = geometry.chromium as GeometryEngine;
    const w = geometry.webkit as GeometryEngine;
    findingsSplit.geometry = diffGeometryFindings(c.keys, w.keys);
    findingsSplit.states = diffGeometryFindings(c.stateKeys, w.stateKeys);
  }

  const sections = buildSections(options, geometry, app, diffs, findingsSplit, landmarkDiffs);
  const preamble = [
    `Engines: ${options.engines.join(", ")}`,
    `Runs: ${options.runs}`,
    `Theme: ${options.theme}; desktop linux: ${options.desktopLinux ? "yes" : "no"}`,
    "Scrollbars: Chromium runs with `--hide-scrollbars` off, as WebKitGTK has no switch for it.",
    "Pointer: Chromium reports a fine pointer and hover, as a desktop browser does (`(hover: hover) and (pointer: fine)`).",
  ];
  if (singleEngine(options)) preamble.push("Single-engine run: no comparisons are made.");
  for (const note of Object.values(app ?? {}).flatMap((e) => e.unsized)) preamble.push(note);
  const result: ParityResult = { title: "agentes.chat: Chromium vs WebKitGTK parity", preamble, sections };

  writeFileSync(
    join(options.out, "report.json"),
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        options: { ...options, engines: options.engines },
        geometry: geometry ? stripBuffers(geometry) : undefined,
        app: app ? stripAppBuffers(app) : undefined,
        pixelDiffs: diffs.map((d) => ({ label: d.label, ...d.diff, diffPngBase64: undefined })),
      },
      null,
      2,
    ),
  );
  writeFileSync(join(options.out, "report.md"), formatReport(result));
  console.log(formatReport(result));
  console.log(`Wrote ${join(options.out, "report.md")}`);
}

function stripBuffers(geometry: Record<string, GeometryEngine>) {
  return Object.fromEntries(Object.entries(geometry).map(([engine, g]) => [engine, { ...g, screenshot: undefined }]));
}

function stripAppBuffers(app: Record<string, AppEngine>) {
  return Object.fromEntries(
    Object.entries(app).map(([engine, e]) => [
      engine,
      { ...e, screens: e.screens.map((s) => ({ ...s, screenshot: undefined })) },
    ]),
  );
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  reapAll();
}
