import { type RefObject, useLayoutEffect, useRef } from "react";

interface OpenWindow {
  readonly close: { current: (() => void) | undefined };
  readonly dialog: RefObject<HTMLDialogElement | null>;
}

/** The windows open now, oldest first: the keyboard belongs to the newest one only. */
const open: OpenWindow[] = [];

const FOCUSABLE = ["a[href]", "button", "input", "select", "textarea"]
  .map((tag) => `${tag}:not([disabled]):not([tabindex="-1"])`)
  .join(",");

/** Focuses a window's first control, or the window itself while it has none (a running export). */
function focusFirst(dialog: HTMLDialogElement): void {
  const first = dialog.querySelector<HTMLElement>(FOCUSABLE);
  if (first === null) dialog.tabIndex = -1;
  (first ?? dialog).focus();
}

/** Keeps Tab inside the window: from its last control to its first, and back. */
function onTab(e: KeyboardEvent, dialog: HTMLDialogElement): void {
  const all = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)];
  const edge = e.shiftKey ? all[0] : all.at(-1);
  const at = document.activeElement;
  // Focus is also outside after a step that removed the button it was on.
  if (edge !== undefined && at !== edge && at !== dialog && dialog.contains(at)) return;
  e.preventDefault();
  if (e.shiftKey && all.length > 0) all.at(-1)?.focus();
  else focusFirst(dialog);
}

function onKeyDown(e: KeyboardEvent): void {
  const top = open.at(-1);
  // While an input method is composing, the key belongs to it.
  if (top === undefined || e.isComposing || e.defaultPrevented) return;
  if (e.key === "Tab" && top.dialog.current !== null) onTab(e, top.dialog.current);
  if (e.key !== "Escape" || top.close.current === undefined) return;
  e.preventDefault();
  top.close.current();
}

/**
 * The keyboard of a pop-up window; its `<dialog>` takes the returned ref. Focus moves into the window when it opens,
 * stays there while Tab is pressed, and goes back to where it was when the window closes. Escape calls `close`
 * wherever the focus is. `close` is `undefined` while the window has no way out (a running export); it then also keeps
 * Escape from a window underneath. `isOpen` is for a hook that is called while its window is not on screen.
 */
export function useModal(
  close: (() => void) | undefined,
  isOpen = true,
): RefObject<HTMLDialogElement | null> {
  const latest = useRef(close);
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    latest.current = close;
  });
  useLayoutEffect(() => {
    if (!isOpen) return;
    const entry: OpenWindow = { close: latest, dialog };
    const opener = document.activeElement;
    const shown = dialog.current;
    if (open.length === 0) document.addEventListener("keydown", onKeyDown);
    open.push(entry);
    if (shown !== null) focusFirst(shown);
    return () => {
      open.splice(open.indexOf(entry), 1);
      if (open.length === 0) document.removeEventListener("keydown", onKeyDown);
      const at = document.activeElement;
      const left = at === null || at === document.body || shown?.contains(at) === true;
      if (left && opener instanceof HTMLElement) opener.focus();
    };
  }, [isOpen]);
  return dialog;
}
