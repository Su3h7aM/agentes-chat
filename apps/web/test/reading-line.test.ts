import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { partAt } from "@/chat/anchor";

afterEach(() => document.body.replaceChildren());

/** An element from `top` to `bottom` on screen. */
function box(top: number, bottom: number, children: HTMLElement[] = [], style = "") {
  const el = document.createElement("div");
  el.style.cssText = style;
  el.append(...children);
  el.getBoundingClientRect = () => ({ top, bottom, height: bottom - top }) as DOMRect;
  return el;
}

test("the part on the line is read inside a row taller than the screen, not the row's own top", () => {
  const words = box(-900, 250);
  const card = box(250, 360);
  const row = box(-900, 400, [box(-900, 400, [words, card])]);
  const list = box(0, 600, [box(-1000, -900), row, box(400, 460)]);
  document.body.append(list);
  expect(partAt(list, 300)).toBe(card);
  expect(partAt(list, 100)).toBe(words);
  expect(partAt(list, 430)).toBe(list.lastElementChild as HTMLElement);
});

test("a part laid over the others, an empty one and the room between two rows are not on the line", () => {
  const actions = box(280, 330, [], "position: absolute");
  const empty = box(300, 300);
  const words = box(200, 380);
  const list = box(0, 600, [box(100, 380, [actions, empty, words]), box(420, 500)]);
  document.body.append(list);
  expect(partAt(list, 300)).toBe(words);
  // Between them: what comes next keeps its place.
  expect(partAt(list, 400)).toBe(list.lastElementChild as HTMLElement);
  expect(partAt(list, 550)).toBeNull();
});
