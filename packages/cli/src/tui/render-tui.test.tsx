import { afterEach, expect, test } from "bun:test";
import { Text } from "ink";
import { createStreamCapture } from "../../test/helpers/stream-capture.ts";
import { renderTui } from "./render-tui.ts";

const capture = createStreamCapture();
afterEach(() => {
  capture.restore();
});

// That Ctrl+C is left to the app is held by `test/e2e/tui-ctrl-c.e2e.test.ts`, in a real terminal.
test("renderTui draws the app on the terminal", () => {
  capture.install();
  const ink = renderTui(<Text>hello from the app</Text>);
  ink.unmount();
  capture.restore();
  expect(capture.stdoutChunks.join("")).toContain("hello from the app");
});
