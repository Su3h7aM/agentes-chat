import { afterEach, expect, test } from "bun:test";
import { setupDom } from "../testing/dom";

setupDom();

import { act, cleanup, render } from "@testing-library/react";
import { useState } from "react";
import { Message, MessageText } from "../src/components/Message";

afterEach(() => cleanup());

/** What comes under a bubble after its row was drawn, without the row drawing again: a first reaction. */
let react: (on: boolean) => void = () => {};
function Reactions() {
  const [on, setOn] = useState(false);
  react = setOn;
  return on ? <div className="ac-reactions">👍</div> : null;
}
let fill: (on: boolean) => void = () => {};
/** A holder that is there from the start and gets its card later. */
function Cards() {
  const [on, setOn] = useState(false);
  fill = setOn;
  return <div className="cards">{on && <a href="https://example.com">card</a>}</div>;
}

const rows = (under: React.ReactNode) => {
  const { container } = render(
    <div>
      <Message author="Bruno" time="8:39">
        <MessageText>first</MessageText>
        {under}
      </Message>
      <Message author="Bruno" time="8:39" grouped>
        <MessageText>second</MessageText>
      </Message>
    </div>,
  );
  const [first, second] = container.querySelectorAll(".ac-msg");
  if (!first || !second) throw new Error("two rows expected");
  return { first, second };
};

for (const [what, under, change] of [
  ["a reaction lands", <Reactions key="r" />, (on: boolean) => react(on)],
  ["an empty holder gets its card", <Cards key="c" />, (on: boolean) => fill(on)],
] as const) {
  test(`${what} under a bubble: its row and the next know it, and forget it when it leaves`, async () => {
    const { first, second } = rows(under);
    expect(second.hasAttribute("data-after-msg")).toBe(true);
    expect(first.hasAttribute("data-bubble-interrupted")).toBe(false);
    expect(second.hasAttribute("data-after-bubble-interrupted")).toBe(false);
    for (const on of [true, false]) {
      await act(async () => {
        change(on);
        await Promise.resolve();
      });
      expect(first.hasAttribute("data-bubble-interrupted")).toBe(on);
      expect(second.hasAttribute("data-after-bubble-interrupted")).toBe(on);
    }
  });
}
