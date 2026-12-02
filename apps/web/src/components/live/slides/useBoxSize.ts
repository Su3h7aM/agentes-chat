import { type RefCallback, useCallback, useRef, useState } from "react";

/** An element's size in page pixels, kept up to date (0×0 until measured, and where nothing is laid out). */
export function useBoxSize<T extends HTMLElement>(): [RefCallback<T>, { w: number; h: number }] {
  const [size, setSize] = useState({ w: 0, h: 0 });
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: T | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      setSize((last) => (last.w === w && last.h === h ? last : { w, h }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    observer.current = new ResizeObserver(measure);
    observer.current.observe(el);
  }, []);
  return [ref, size];
}
