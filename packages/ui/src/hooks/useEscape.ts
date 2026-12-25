import { useEffect, useRef } from "react";

/** The windows open now, oldest first: Escape goes to the newest one only. */
const open: Array<{ current: (() => void) | undefined }> = [];

function onKeyDown(e: KeyboardEvent): void {
  // While an input method is composing, Escape belongs to it.
  if (e.key !== "Escape" || e.isComposing || e.defaultPrevented) return;
  const close = open.at(-1)?.current;
  if (close === undefined) return;
  e.preventDefault();
  close();
}

/**
 * Closes a pop-up window with Escape, wherever the focus is. `close` is `undefined` while the window has no way out
 * (a running export); it then also keeps Escape from a window underneath. `isOpen` is for a hook that is called
 * while its window is not on screen.
 */
export function useEscape(close: (() => void) | undefined, isOpen = true): void {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!isOpen) return;
    if (open.length === 0) document.addEventListener("keydown", onKeyDown);
    open.push(latest);
    return () => {
      open.splice(open.indexOf(latest), 1);
      if (open.length === 0) document.removeEventListener("keydown", onKeyDown);
    };
  }, [isOpen]);
}
