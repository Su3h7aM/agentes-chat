import { type BrowserFrame, browserFrameDataUrl } from "@agenteschat/client";
import { memo, type RefObject, useLayoutEffect, useRef } from "react";

/**
 * The live page's picture (ADR 0040 §7.1), a component of its own so that a new frame redraws only this image. Its
 * bytes (the frame socket) become a `blob:` address the browser decodes off the main thread, its base64 (the realtime
 * socket) a `data:` one. The address is set on the image in an effect, never while rendering (a render React throws
 * away, as StrictMode's second one, would leave its address behind); each `blob:` address the image no longer shows
 * is freed once it has the newer one (or failed to), so the picture on screen never goes blank, and all of them
 * when it goes.
 */
export const LivePicture = memo(function LivePicture({
  frame,
  alt,
  imgRef,
}: {
  frame: BrowserFrame;
  alt: string;
  /** The image, for where a point lands on the page (`pagePoint` with its box). */
  imgRef: RefObject<HTMLImageElement | null>;
}) {
  /** `blob:` addresses made here and not freed yet, oldest first. */
  const made = useRef<{ url: string; revoke: () => void }[]>([]);
  useLayoutEffect(() => {
    const img = imgRef.current;
    if (!img) return;
    const settled = () => {
      const shown = img.getAttribute("src");
      for (const picture of made.current) if (picture.url !== shown) picture.revoke();
      made.current = made.current.filter((picture) => picture.url === shown);
    };
    img.addEventListener("load", settled);
    img.addEventListener("error", settled);
    return () => {
      img.removeEventListener("load", settled);
      img.removeEventListener("error", settled);
      for (const picture of made.current) picture.revoke();
      made.current = [];
    };
  }, [imgRef]);
  useLayoutEffect(() => {
    const img = imgRef.current;
    if (!img) return;
    if (!frame.jpeg) {
      const src = browserFrameDataUrl(frame);
      if (src) img.src = src;
      return;
    }
    const url = URL.createObjectURL(new Blob([frame.jpeg], { type: "image/jpeg" }));
    made.current.push({ url, revoke: () => URL.revokeObjectURL(url) });
    img.src = url;
    // Frames skipped by the decoder never fire load or error. Keep the oldest displayed URL and the newest request.
    while (made.current.length > 2) {
      const [skipped] = made.current.splice(1, 1);
      skipped?.revoke();
    }
  }, [frame, imgRef]);
  return <img ref={imgRef} alt={alt} draggable={false} />;
});
