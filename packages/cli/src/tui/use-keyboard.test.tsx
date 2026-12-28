import { afterEach, expect, test } from "bun:test";
import type { EventEmitter } from "node:events";
import { render, Text } from "ink";

import { systemClock } from "./clock.ts";
import { KeyboardStdin, SizedStdout, WIDE } from "./testing/App.lifecycle.test-helpers.tsx";
import { makeHistoryPath } from "./testing/context.ts";
import { createTuiStore } from "./tui-store.ts";
import { useKeyboard } from "./use-keyboard.ts";
import type { RunControl } from "./use-run-control.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/** Renders the hook over a stdin that is, or is not, a terminal; gives back what raw mode was set to. */
function mount(isTTY: boolean): { stdin: EventEmitter; raw: boolean[]; unmount: () => void } {
  const raw: boolean[] = [];
  const stdin = Object.assign(new KeyboardStdin(), {
    isTTY,
    setRawMode(on: boolean) {
      raw.push(on);
      return this;
    },
  });
  const history = makeHistoryPath("nimbus-tui-use-keyboard-");
  const deps = { store: createTuiStore(), clock: systemClock, historyPath: history.path };
  // No key of these tests reaches it.
  const control = {} as RunControl;
  function Probe(): React.JSX.Element {
    return <Text>[{useKeyboard({ ...deps, control }).editor.text}]</Text>;
  }
  const ink = render(<Probe />, {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: new SizedStdout(WIDE) as unknown as NodeJS.WriteStream,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  cleanups.push(history.cleanup, ink.unmount);
  return { stdin, raw, unmount: ink.unmount };
}

test("a terminal is in raw mode from the first frame until the end, and no listener is left", () => {
  const { stdin, raw, unmount } = mount(true);
  expect(raw).toContain(true);
  expect(stdin.listenerCount("data")).toBe(1);
  unmount();
  expect(raw.at(-1)).toBe(false);
  expect(stdin.listenerCount("data")).toBe(0);
});

test("a stdin that is no terminal is never asked for raw mode, which would throw", () => {
  const { stdin, raw, unmount } = mount(false);
  unmount();
  expect(raw).toEqual([]);
  expect(stdin.listenerCount("data")).toBe(0);
});
