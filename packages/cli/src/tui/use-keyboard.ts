/**
 * The one owner of the keyboard, from the first frame to the last: raw mode, bracketed paste and
 * the listener. The boxes only draw.
 */
import { usePaste, useStdin } from "ink";
import React from "react";

import type { Clock } from "./clock.ts";
import { Keyboard } from "./keyboard.ts";
import type { TuiStore } from "./tui-store.ts";
import type { RunControl } from "./use-run-control.ts";

interface Deps {
  readonly store: TuiStore;
  readonly clock: Clock;
  readonly historyPath: string;
  readonly control: RunControl;
}

/** The paste itself is read from the keys below; this only has Ink switch bracketed paste on. */
const ignorePaste = (): void => undefined;

export function useKeyboard({ store, clock, historyPath, control }: Deps): Keyboard {
  const [, redraw] = React.useReducer((n: number) => n + 1, 0);
  const controlRef = React.useRef(control);
  controlRef.current = control;
  const [keyboard] = React.useState(
    () =>
      new Keyboard({
        store,
        clock,
        historyPath,
        control: () => controlRef.current,
        changed: redraw,
      }),
  );

  React.useEffect(() => {
    void keyboard.loadHistory();
  }, [keyboard]);

  const { stdin, setRawMode, isRawModeSupported } = useStdin();

  // Without raw mode the terminal keeps the keys until Enter, and Ctrl+C ends the program.
  React.useLayoutEffect(() => {
    if (!isRawModeSupported) return;
    setRawMode(true);
    return () => {
      setRawMode(false);
    };
  }, [setRawMode, isRawModeSupported]);

  usePaste(ignorePaste, { isActive: isRawModeSupported });

  React.useLayoutEffect(() => {
    const handler = (data: unknown): void => {
      keyboard.data(String(data));
    };
    stdin?.on("data", handler);
    return () => {
      stdin?.off("data", handler);
      keyboard.dispose();
    };
  }, [stdin, keyboard]);

  return keyboard;
}
