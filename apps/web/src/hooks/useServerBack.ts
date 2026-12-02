import { HEALTH_PATH } from "@agenteschat/client";
import { useEffect } from "react";

/** How often a screen that couldn't reach the server asks whether it's back. */
const ASK_EVERY_MS = 5000;

/** Whether the server's health answers 200; no answer is a no. */
async function serverAnswers(signal: AbortSignal): Promise<boolean> {
  try {
    const res = await fetch(HEALTH_PATH, { cache: "no-store", credentials: "same-origin", signal });
    return res.status === 200;
  } catch {
    return false;
  }
}

/**
 * While `on`: asks the server's health every 5 s while the tab is visible, and as soon as the network is back, and
 * reloads the page once it answers. Plain `fetch`: the screen may stand above the app's providers.
 */
export function useServerBack(on: boolean) {
  useEffect(() => {
    if (!on) return;
    const controller = new AbortController();
    let asking = false;
    const ask = () => {
      if (asking || document.visibilityState === "hidden") return;
      asking = true;
      void serverAnswers(controller.signal).then((back) => {
        asking = false;
        if (back && !controller.signal.aborted) window.location.reload();
      });
    };
    const timer = setInterval(ask, ASK_EVERY_MS);
    const online = ask;
    window.addEventListener("online", online);
    return () => {
      controller.abort();
      clearInterval(timer);
      window.removeEventListener("online", online);
    };
  }, [on]);
}
