import { createVirtualizer, type VirtualizerOptions } from "@ui-sdk/core";
import { useCallback, useLayoutEffect, useState, useSyncExternalStore } from "react";

interface VirtualListConfig<Item> {
  items: readonly Item[];
  key: (item: Item, index: number) => string;
  estimate: (index: number) => number;
  findable?: (item: Item, index: number) => string;
  keep?: () => readonly number[];
  refreshKey?: unknown;
}

/**
 * The virtualizer over a config it keeps itself: its callbacks read the latest config, which `sync` swaps after each
 * commit, so nothing reads a ref while rendering.
 */
function virtualListOver<Item>(first: VirtualListConfig<Item>) {
  let config = first;
  const options: VirtualizerOptions = {
    count: () => config.items.length,
    key: (index) => {
      const item = config.items[index];
      return item === undefined ? "" : config.key(item, index);
    },
    estimate: (index) => config.estimate(index),
    overscan: 5,
    scrollMargin: 0,
    findable: (index) => {
      const item = config.items[index];
      return item === undefined ? "" : (config.findable?.(item, index) ?? "");
    },
    keep: () => config.keep?.() ?? [],
  };
  const virtual = createVirtualizer(options);
  return {
    virtual,
    /** Takes the committed config; its rows or refresh key changing re-measures. */
    sync(next: VirtualListConfig<Item>) {
      const changed = config.items !== next.items || config.refreshKey !== next.refreshKey;
      config = next;
      if (changed) virtual.refresh();
    },
    setScrollMargin(margin: number) {
      options.scrollMargin = margin;
      virtual.refresh();
    },
  };
}

/** A list keeps its measured rows while its data, filter, or copy changes. */
export function useVirtualList<Item>(config: VirtualListConfig<Item>) {
  const [list] = useState(() => virtualListOver(config));
  const { virtual, setScrollMargin } = list;
  const virtualRows = useSyncExternalStore(virtual.subscribe, virtual.items, virtual.items);

  useLayoutEffect(() => list.sync(config));

  const connectList = useCallback(
    (list: HTMLElement | null) => {
      if (!list) return;
      let scroller: HTMLElement | null = list.parentElement;
      const shellMain = list.closest<HTMLElement>(".shell__main");
      while (scroller && scroller !== shellMain) {
        const overflowY = getComputedStyle(scroller).overflowY;
        if (overflowY === "auto" || overflowY === "scroll") break;
        scroller = scroller.parentElement;
      }
      const activeScroller = scroller ?? shellMain;
      if (!activeScroller) return;

      const updateMargin = () => {
        const listTop = list.getBoundingClientRect().top;
        const scrollerTop = activeScroller.getBoundingClientRect().top + activeScroller.clientTop;
        setScrollMargin(listTop - scrollerTop + activeScroller.scrollTop);
      };
      updateMargin();
      const disconnect = virtual.connect(activeScroller, { findable: true });
      const layoutRoot = list.closest<HTMLElement>(".audit, .members-page") ?? list.parentElement;
      const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(updateMargin);
      observer?.observe(layoutRoot ?? list);
      return () => {
        observer?.disconnect();
        disconnect();
      };
    },
    [setScrollMargin, virtual],
  );

  return { virtual, virtualRows, connectList };
}
