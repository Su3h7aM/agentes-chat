import { expect, test } from "bun:test";
import { Glob } from "bun";
import { gutterIgnored, markScrollbarGutter, measureGutter } from "../src/lib/scrollbar-gutter";

const roots = [
  new URL("../src/", import.meta.url).pathname,
  new URL("../../../packages/ui/src/", import.meta.url).pathname,
];

/** Every stylesheet of the web app and the kit. */
async function sheets() {
  const found: { path: string; css: string }[] = [];
  for (const root of roots) {
    for await (const path of new Glob("**/*.css").scan({ cwd: root, absolute: true })) {
      found.push({ path, css: await Bun.file(path).text() });
    }
  }
  return found;
}

/** The declaration blocks of a sheet (the innermost `{ … }`), comments removed. */
const blocks = (css: string) =>
  [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/\{([^{}]*)\}/g)].map((m) => m[1] ?? "");

test("every user-select has its -webkit- twin in the same block (WebKitGTK ignores the unprefixed one)", async () => {
  const missing: string[] = [];
  for (const { path, css } of await sheets()) {
    for (const block of blocks(css)) {
      for (const m of block.matchAll(/(?<![-\w])user-select:\s*([^;}]+)/g)) {
        const twin = new RegExp(`-webkit-user-select:\\s*${(m[1] ?? "").trim()}\\s*(;|$)`);
        if (!twin.test(block)) missing.push(`${path}: user-select: ${m[1]}`);
      }
    }
  }
  expect(missing).toEqual([]);
});

test("gutterIgnored: only a gutter that keeps nothing beside a scrollbar that takes room", () => {
  expect(gutterIgnored({ stable: 0, forced: 8 })).toBe(true);
  expect(gutterIgnored({ stable: 8, forced: 8 })).toBe(false);
  // Overlay scrollbars take no room anywhere: nothing to keep.
  expect(gutterIgnored({ stable: 0, forced: 0 })).toBe(false);
});

/** A document whose boxes measure as given, by their `overflow-y`. */
function fakeDoc(sizes: { auto: [number, number]; scroll: [number, number] }) {
  const made: any[] = [];
  const element = () => {
    const el: any = {
      style: {} as Record<string, string>,
      attrs: {} as Record<string, string>,
      setAttribute(k: string, v: string) {
        this.attrs[k] = v;
      },
      append() {},
      remove() {},
      get offsetWidth() {
        return (/overflow-y:(\w+)/.exec(this.style.cssText ?? "")?.[1] === "auto" ? sizes.auto : sizes.scroll)[0];
      },
      get clientWidth() {
        return (/overflow-y:(\w+)/.exec(this.style.cssText ?? "")?.[1] === "auto" ? sizes.auto : sizes.scroll)[1];
      },
    };
    made.push(el);
    return el;
  };
  const html: any = { dataset: {} };
  return { createElement: element, body: { append() {} }, documentElement: html } as unknown as Document & {
    documentElement: { dataset: Record<string, string> };
  };
}

test("the probe marks data-gutter only when the stable gutter reserves nothing", () => {
  const ignored = fakeDoc({ auto: [100, 100], scroll: [100, 92] });
  expect(measureGutter(ignored)).toEqual({ stable: 0, forced: 8 });
  markScrollbarGutter(ignored);
  expect(ignored.documentElement.dataset.gutter).toBe("none");

  const kept = fakeDoc({ auto: [100, 92], scroll: [100, 92] });
  markScrollbarGutter(kept);
  expect(kept.documentElement.dataset.gutter).toBeUndefined();
});

test("the probe learns nothing where nothing is laid out, and stays quiet without a document", () => {
  const none = fakeDoc({ auto: [0, 0], scroll: [0, 0] });
  expect(measureGutter(none)).toBeNull();
  markScrollbarGutter(none);
  expect(none.documentElement.dataset.gutter).toBeUndefined();
  expect(() => markScrollbarGutter(undefined)).not.toThrow();
});
