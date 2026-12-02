/**
 * Browser drivers for the parity harness, behind one interface: Chromium over the DevTools Protocol, and WebKitGTK's
 * MiniBrowser over W3C WebDriver (`WebKitWebDriver`). No npm dependency: a WebSocket for Chromium, `fetch` for WebDriver.
 *
 * Every spawned browser or driver is registered, and a signal or an exit kills what is still running, so a crashed run
 * leaves no orphan `chromium`, `WebKitWebDriver` or `MiniBrowser` process behind.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findChrome } from "../geometry/check";

export type Engine = "chromium" | "webkit";

/** A temp folder longer than this pushes Chromium's `SingletonSocket` path past the Unix socket limit. */
const LONG_TEMP_DIR = 40;

/**
 * Where Chromium's temporary files go: its profile, and its `SingletonSocket`, which Chromium makes under `TMPDIR`. A
 * Unix socket path is capped at about 108 bytes, so a long `TMPDIR` (a per-app temp folder, say) makes the browser
 * refuse to start: "Socket path too long". A short `/tmp` is used then; otherwise the system temp folder.
 */
export function profileBase(temp = tmpdir()): string {
  return temp.length > LONG_TEMP_DIR && existsSync("/tmp") ? "/tmp" : temp;
}

/**
 * The media features a desktop Chromium reports: a fine pointer and a hover-capable one. Headless Chromium reports
 * neither, so `(hover: hover) and (pointer: fine)` fails there and the page draws its touch layout (the classic
 * scrollbars, the pills that show only on hover shown always).
 */
export const DESKTOP_POINTER_FLAGS = [
  "--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2",
] as const;

/**
 * The browser could not make its viewport the size asked for. WebKitGTK's MiniBrowser has a minimum window width
 * (405 px here), so a phone-width viewport can't be reproduced there; the caller decides whether that is a skip.
 */
export class ViewportError extends Error {
  constructor(
    readonly requested: { width: number; height: number },
    readonly achieved: { width: number; height: number },
  ) {
    super(`viewport is ${achieved.width}×${achieved.height}, not ${requested.width}×${requested.height}`);
    this.name = "ViewportError";
  }
}

/** A cookie for the origin it belongs to. */
export interface CookieSpec {
  name: string;
  value: string;
  /** The origin the cookie is set for, such as `http://localhost:3000`. */
  url: string;
}

export interface BrowserDriver {
  readonly engine: Engine;
  /** Makes the inner viewport exactly `width × height` CSS pixels. */
  setViewport(width: number, height: number): Promise<void>;
  goto(url: string): Promise<void>;
  /** Evaluates an expression in the page and resolves its value (a promise is awaited). */
  eval<T = unknown>(expression: string): Promise<T>;
  /** A PNG of the viewport. */
  screenshot(): Promise<Buffer>;
  setCookie(cookie: CookieSpec): Promise<void>;
  close(): Promise<void>;
}

/** Something a signal handler can kill synchronously. */
interface Reapable {
  reap(): void;
}

const live = new Set<Reapable>();
let hooked = false;

/** Kills everything still registered. Idempotent: a closed driver is removed from the set. */
export function reapAll() {
  for (const d of [...live]) d.reap();
}

function hookExit() {
  if (hooked) return;
  hooked = true;
  process.on("exit", reapAll);
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const) {
    process.on(signal, () => {
      reapAll();
      process.exit(code);
    });
  }
}

function track(d: Reapable) {
  hookExit();
  live.add(d);
  return d;
}

function untrack(d: Reapable) {
  live.delete(d);
}

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

/** Waits until `check` returns true, or throws `what` after `timeoutMs`. */
async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs: number, what: string) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await check()) return;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** Whether a process with this pid is still alive. */
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killPid(pid: number) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Chromium: DevTools Protocol over a WebSocket.
// ---------------------------------------------------------------------------------------------------------------------

export interface ChromiumOptions {
  /** The browser binary. Defaults to `CHROME_BIN`, then a Chrome found on the machine. */
  bin?: string;
  /** Hides scrollbars (`--hide-scrollbars`). WebKitGTK has no equivalent, so the parity runs leave it off. */
  hideScrollbars?: boolean;
  env?: Record<string, string>;
}

export async function launchChromium(options: ChromiumOptions = {}): Promise<BrowserDriver> {
  const bin = options.bin ?? process.env.CHROME_BIN ?? findChrome();
  const base = profileBase();
  const profile = mkdtempSync(join(base, "parity-chromium-"));
  const proc = Bun.spawn(
    [
      bin,
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--allow-file-access-from-files",
      "--font-render-hinting=none",
      "--no-first-run",
      "--remote-debugging-port=0",
      ...DESKTOP_POINTER_FLAGS,
      `--user-data-dir=${profile}`,
      ...(options.hideScrollbars ? ["--hide-scrollbars"] : []),
      "about:blank",
    ],
    { stdout: "ignore", stderr: "pipe", env: { ...process.env, TMPDIR: base, ...options.env } },
  );

  let log = "";
  const reader = proc.stderr.getReader();
  const decoder = new TextDecoder();
  let wsUrl: string | undefined;
  const deadline = Date.now() + 30_000;
  try {
    while (!wsUrl) {
      if (Date.now() > deadline) throw new Error(`Chromium did not open a DevTools port: ${log.slice(-500)}`);
      const { value, done } = await reader.read();
      if (done) throw new Error(`Chromium exited before it opened a DevTools port: ${log.slice(-500)}`);
      log += decoder.decode(value);
      wsUrl = log.match(/ws:\/\/\S+/)?.[0];
    }
  } catch (error) {
    proc.kill("SIGKILL");
    rmSync(profile, { recursive: true, force: true });
    throw error;
  }
  // Drained for the browser's whole life: a full stderr pipe would block Chromium mid-run.
  void (async () => {
    while (!(await reader.read()).done);
  })();

  const ws = new WebSocket(wsUrl);
  await new Promise<void>((ok, fail) => {
    ws.onopen = () => ok();
    ws.onerror = () => fail(new Error("Could not open the DevTools socket"));
  });
  let nextId = 0;
  const waiting = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
  ws.onmessage = (event) => {
    const message = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message: string } };
    if (message.id === undefined) return;
    const call = waiting.get(message.id);
    if (!call) return;
    waiting.delete(message.id);
    if (message.error) call.fail(new Error(message.error.message));
    else call.ok(message.result);
  };
  const send = <T = Record<string, unknown>>(method: string, params: object = {}, sessionId?: string): Promise<T> =>
    new Promise<T>((ok, fail) => {
      nextId += 1;
      waiting.set(nextId, { ok: ok as (v: unknown) => void, fail });
      ws.send(JSON.stringify({ id: nextId, method, params, sessionId }));
    });

  const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  await send("Page.enable", {}, sessionId);
  await send("Runtime.enable", {}, sessionId);

  let closed = false;
  const reap = () => {
    if (closed) return;
    closed = true;
    try {
      ws.close();
    } catch {
      // The socket may be gone with the browser.
    }
    proc.kill("SIGKILL");
    rmSync(profile, { recursive: true, force: true });
    untrack(driver);
  };
  const driver: BrowserDriver & Reapable = {
    engine: "chromium",
    reap,
    async setViewport(width, height) {
      await send(
        "Emulation.setDeviceMetricsOverride",
        { width, height, deviceScaleFactor: 1, mobile: false },
        sessionId,
      );
      const size = await driver.eval<[number, number]>("[innerWidth, innerHeight]");
      if (size[0] !== width || size[1] !== height) {
        throw new ViewportError({ width, height }, { width: size[0], height: size[1] });
      }
    },
    async goto(url) {
      const { errorText } = await send<{ errorText?: string }>("Page.navigate", { url }, sessionId);
      if (errorText) throw new Error(`Chromium could not open ${url}: ${errorText}`);
      await waitFor(() => driver.eval<boolean>("document.readyState === 'complete'"), 60_000, `${url} to load`);
    },
    async eval<T>(expression: string) {
      const result = await send<{
        result: { value: T };
        exceptionDetails?: { exception?: { description?: string }; text?: string };
      }>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (result.exceptionDetails) {
        throw new Error(
          result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "evaluate failed",
        );
      }
      return result.result.value;
    },
    async screenshot() {
      const { data } = await send<{ data: string }>("Page.captureScreenshot", { format: "png" }, sessionId);
      return Buffer.from(data, "base64");
    },
    async setCookie(cookie) {
      await send("Network.setCookie", { name: cookie.name, value: cookie.value, url: cookie.url }, sessionId);
    },
    async close() {
      if (closed) return;
      try {
        await send("Browser.close");
      } catch {
        // Closing the socket below ends it anyway.
      }
      await waitFor(() => proc.exitCode !== null, 3_000, "Chromium to exit").catch(() => {});
      reap();
    },
  };
  track(driver);
  // Resolves the browser's own exit too, so an external kill also clears the registry entry.
  void proc.exited.then(() => untrack(driver));
  return driver;
}

// ---------------------------------------------------------------------------------------------------------------------
// WebKitGTK: W3C WebDriver through WebKitWebDriver, driving MiniBrowser with --automation.
// ---------------------------------------------------------------------------------------------------------------------

export interface WebKitOptions {
  /** `WebKitWebDriver`. */
  driverBin?: string;
  /** The MiniBrowser to automate. */
  browserBin?: string;
  /** Extra environment for the driver and the browser, such as `LANG`, `WEBKIT_DISABLE_DMABUF_RENDERER` or `DISPLAY`. */
  env?: Record<string, string>;
}

/** A free TCP port on loopback. */
async function freePort() {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);
  return port;
}

export async function launchWebKit(options: WebKitOptions = {}): Promise<BrowserDriver> {
  const driverBin = options.driverBin ?? "/usr/bin/WebKitWebDriver";
  const browserBin = options.browserBin ?? "/usr/lib/webkit2gtk-4.1/MiniBrowser";
  for (const [label, path] of [
    ["WebKitWebDriver", driverBin],
    ["MiniBrowser", browserBin],
  ] as const) {
    if (!existsSync(path)) throw new Error(`${label} not found at ${path}: install webkit2gtk-4.1 or set its path`);
  }
  const port = await freePort();
  const env = { ...process.env, ...options.env } as Record<string, string>;
  const proc = Bun.spawn([driverBin, "-p", String(port), "--host=127.0.0.1"], {
    stdout: "ignore",
    stderr: "pipe",
    env,
  });
  let stderr = "";
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr) stderr = (stderr + decoder.decode(chunk)).slice(-2000);
  })();

  const base = `http://127.0.0.1:${port}`;
  const request = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as { value?: unknown };
    if (!res.ok) {
      const message = (json.value as { message?: string } | undefined)?.message ?? `HTTP ${res.status}`;
      throw new Error(`WebDriver ${method} ${path}: ${message}`);
    }
    return json.value;
  };

  let sessionId = "";
  let browserPid = 0;
  let closed = false;
  const reap = () => {
    if (closed) return;
    closed = true;
    proc.kill("SIGKILL");
    if (browserPid && alive(browserPid)) killPid(browserPid);
    untrack(driver);
  };

  try {
    await waitFor(
      async () => {
        try {
          await request("GET", "/status");
          return true;
        } catch {
          return false;
        }
      },
      10_000,
      "WebKitWebDriver to listen",
    );
    const session = (await request("POST", "/session", {
      capabilities: {
        alwaysMatch: {
          browserName: "MiniBrowser",
          "webkitgtk:browserOptions": { binary: browserBin, args: ["--automation"] },
        },
      },
    })) as { sessionId: string; capabilities: Record<string, unknown> };
    sessionId = session.sessionId;
    browserPid = Number(session.capabilities["webkit:processID"]) || 0;
    await request("POST", `/session/${sessionId}/timeouts`, { script: 120_000, pageLoad: 60_000 });
  } catch (error) {
    reap();
    throw new Error(`${(error as Error).message}${stderr ? `\n${stderr.trim()}` : ""}`);
  }

  const exec = async <T>(expression: string): Promise<T> => {
    // The page's own script runs on the page: the expression is evaluated as a promise and answered through the
    // callback WebDriver passes last, so async work resolves like it does in Chromium.
    const body = expression.trim().replace(/;+$/, "");
    const script = [
      "const done = arguments[arguments.length - 1];",
      `Promise.resolve().then(() => (${body})).then(`,
      "  (value) => done({ ok: true, value }),",
      "  (error) => done({ ok: false, error: String((error && error.stack) || error) }));",
    ].join("\n");
    const result = (await request("POST", `/session/${sessionId}/execute/async`, { script, args: [] })) as {
      ok: boolean;
      value?: T;
      error?: string;
    };
    if (!result.ok) throw new Error(result.error ?? "evaluate failed");
    return result.value as T;
  };

  const driver: BrowserDriver & Reapable = {
    engine: "webkit",
    reap,
    async setViewport(width, height) {
      // WebDriver sets the window's outer size, so the viewport is measured and the difference set again until
      // the inner size is exactly the target (window decorations are not part of the viewport).
      for (let attempt = 0; attempt < 8; attempt++) {
        const [innerWidth, innerHeight] = await exec<[number, number]>("[innerWidth, innerHeight]");
        if (innerWidth === width && innerHeight === height) return;
        const rect = (await request("GET", `/session/${sessionId}/window/rect`)) as { width: number; height: number };
        await request("POST", `/session/${sessionId}/window/rect`, {
          width: rect.width + (width - innerWidth),
          height: rect.height + (height - innerHeight),
        });
        await sleep(100);
      }
      const [w, h] = await exec<[number, number]>("[innerWidth, innerHeight]");
      throw new ViewportError({ width, height }, { width: w, height: h });
    },
    async goto(url) {
      await request("POST", `/session/${sessionId}/url`, { url });
      await waitFor(() => exec<boolean>("document.readyState === 'complete'"), 60_000, `${url} to load`);
    },
    eval: exec,
    async screenshot() {
      const data = (await request("GET", `/session/${sessionId}/screenshot`)) as string;
      return Buffer.from(data, "base64");
    },
    async setCookie(cookie) {
      const url = new URL(cookie.url);
      // WebKitGTK keeps a cookie added through WebDriver only when it has a SameSite policy: without one the cookie
      // is accepted and never sent (measured against MiniBrowser 2.54). The expiry keeps it for the run.
      await request("POST", `/session/${sessionId}/cookie`, {
        cookie: {
          name: cookie.name,
          value: cookie.value,
          domain: url.hostname,
          path: "/",
          sameSite: "Lax",
          expiry: Math.floor(Date.now() / 1000) + 86_400,
        },
      });
    },
    async close() {
      if (closed) return;
      try {
        await request("DELETE", `/session/${sessionId}`);
      } catch {
        // The driver is killed below; the session dies with it.
      }
      await waitFor(() => proc.exitCode !== null, 3_000, "WebKitWebDriver to exit").catch(() => {});
      reap();
    },
  };
  track(driver);
  void proc.exited.then(() => untrack(driver));
  return driver;
}
