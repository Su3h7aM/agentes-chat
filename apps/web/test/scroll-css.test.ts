import { expect, test } from "bun:test";
import { join } from "node:path";
import { Glob } from "bun";

const ROOT = join(import.meta.dir, "..", "..", "..");

/** The part of a selector outside `:has(...)`; a sibling combinator there with `:has(...)` is the WebKitGTK stall. */
function outsideHas(selector: string): string {
  let text = selector;
  let out = "";
  while (true) {
    const at = text.indexOf(":has(");
    if (at === -1) return out + text;
    out += text.slice(0, at);
    let i = at + 5;
    let depth = 1;
    while (i < text.length && depth > 0) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")") depth--;
      i++;
    }
    text = text.slice(i);
  }
}

function siblingOutsideHas(selector: string): boolean {
  const rest = outsideHas(selector);
  let depth = 0;
  for (const c of rest) {
    if (c === "[" || c === "(") depth++;
    else if (c === "]" || c === ")") depth--;
    else if (depth === 0 && (c === "+" || c === "~")) return true;
  }
  return false;
}

test("no stylesheet mixes :has(...) with a sibling combinator", async () => {
  // WebKitGTK 2.54 invalidates every row's style on a prepend when a rule holds both `:has()` and `+`/`~`, taking
  // hundreds of ms per older page. Message state rides attributes (`data-part`, `data-after-*`, `data-bubble-*`) instead.
  const globs = ["apps/web/src/**/*.css", "packages/ui/src/**/*.css"];
  const offenders: string[] = [];
  for (const pattern of globs) {
    for await (const file of new Glob(pattern).scan({ cwd: ROOT })) {
      const text = await Bun.file(join(ROOT, file)).text();
      const clean = text.replace(/\/\*[\s\S]*?\*\//g, "");
      for (const match of clean.matchAll(/([^{}]+)\{/g)) {
        const selector = (match[1] ?? "").trim();
        if (!selector || selector.startsWith("@") || !selector.includes(":has(")) continue;
        for (const part of selector.split(",")) {
          if (part.includes(":has(") && siblingOutsideHas(part))
            offenders.push(`${file}: ${part.trim().slice(0, 140)}`);
        }
      }
    }
  }
  expect(offenders).toEqual([]);
});
