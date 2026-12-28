/**
 * Ctrl+C, a paste and Esc in `nimbus tui`, in a real terminal. The component tests hand the key to the app; whether a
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

test("Ctrl+C stops the model, a held one keeps the app open, two when idle exit", async () => {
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
  const stopped = (id: string): Promise<void> =>
    until(`${id} was not stopped`, () =>
      calls().includes(`engine.cancelStream {"streamId":"${id}"}`),
    );
  const asked = (input: string): Promise<void> =>
    until(`${input} was not sent`, () => calls().includes(`engine.askStream {"input":"${input}"`));
  try {
    await until("no input line", () => screen.includes("/ for commands"));
    child.terminal?.write("hi");
    child.terminal?.write("\r");
    await asked("hi");
    child.terminal?.write("\x03");
    await stopped("s1");
    await until("nothing on the screen", () => screen.includes("(canceled by user)"));
    expect(child.exitCode).toBeNull();

    // A held key: the first stops the answer, the repeats after it must not exit.
    child.terminal?.write("more\r");
    await asked("more");
    child.terminal?.write("\x03");
    await Bun.sleep(300);
    for (let i = 0; i < 60; i++) {
      child.terminal?.write("\x03");
      await Bun.sleep(30);
    }
    await stopped("s2");
    expect(child.exitCode).toBeNull();

    // A pasted line break stays in the box; only the Enter after it sends.
    child.terminal?.write("\x1b[200~one\rtwo\x1b[201~");
    child.terminal?.write("\r");
    await asked("one\\ntwo");
    expect(calls()).not.toContain('"input":"one"');

    child.terminal?.write("\x1b");
    await stopped("s3");

    // `/clear` erases the screen, and the header and the box are drawn again under it.
    const before = screen.length;
    child.terminal?.write("/clear\r");
    const redrawn = (): string => screen.slice(screen.indexOf("\x1b[2J", before));
    await until("the screen was not erased and drawn again", () => {
      const erased = screen.indexOf("\x1b[2J", before) >= 0;
      return erased && redrawn().includes("Nimbus") && redrawn().includes("/ for commands");
    });
    expect(redrawn()).not.toContain("canceled by user");

    // Longer than the time in which a Ctrl+C after a stop is ignored. Two at once: on a slow
    // machine a first press alone may be more than two seconds before the second.
    await Bun.sleep(1_500);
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
