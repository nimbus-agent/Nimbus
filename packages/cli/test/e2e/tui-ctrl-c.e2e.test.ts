/**
 * Ctrl+C in `nimbus tui`, in a real terminal. The component tests hand the key to the app; whether a
 * terminal does so depends on raw mode and on Ink's own Ctrl+C, which only a terminal shows.
 */
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "nimbus-tui-pty-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

test("the first Ctrl+C stops the model and keeps the app open, the second exits", async () => {
  const log = join(dir, "calls.log");
  let screen = "";
  const decoder = new TextDecoder();
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, "fixtures", "tui-app.tsx"), log],
    {
      // Ink draws nothing until the end where it finds itself in CI.
      env: { ...process.env, TERM: "xterm-256color", CI: "false" },
      terminal: {
        cols: 100,
        rows: 40,
        data: (_terminal, bytes) => {
          screen += decoder.decode(bytes, { stream: true });
        },
      },
    },
  );
  const calls = (): string => (existsSync(log) ? readFileSync(log, "utf8") : "");
  const until = async (what: string, met: () => boolean): Promise<void> => {
    for (let i = 0; i < 600 && !met(); i++) {
      if (child.exitCode !== null) break;
      await Bun.sleep(50);
    }
    if (!met()) throw new Error(`${what} (exit ${String(child.exitCode)}): ${calls()}\n${screen}`);
  };
  try {
    await until("no input line", () => screen.includes("nimbus>"));
    child.terminal?.write("hi");
    child.terminal?.write("\r");
    await until("the question was not sent", () =>
      calls().includes('engine.askStream {"input":"hi"'),
    );
    child.terminal?.write("\x03");
    await until("the model was not stopped", () =>
      calls().includes('engine.cancelStream {"streamId":"s1"}'),
    );
    await until("nothing on the screen", () => screen.includes("(canceled by user)"));
    expect(child.exitCode).toBeNull();
    // Two at once: on a slow machine the first press above may be more than two seconds ago.
    child.terminal?.write("\x03\x03");
    expect(await child.exited).toBe(0);
    expect(calls()).toContain("exit");
    expect(calls()).not.toContain("SIGINT");
  } finally {
    child.kill();
    await child.exited;
    child.terminal?.close();
  }
}, 90_000);
