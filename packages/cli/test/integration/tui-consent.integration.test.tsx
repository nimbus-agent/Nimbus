/**
 * `nimbus tui` answers a consent request from the REAL gateway IPC server over a real socket.
 * The TUI once listened for a notification the gateway never sends while its own tests emitted that
 * notification themselves, so only a test with both real ends can hold the two together (#2170).
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "ink-testing-library";

import { createIpcServer } from "../../../gateway/src/ipc/server/index.ts";
import { MockVault } from "../../../gateway/src/vault/mock.ts";
// The implementation, not its facade: CLI tests mock the facade process-wide, and CI runs `--no-isolate`.
import { ProvingIpcClient } from "../../src/lib/ipc-proof/proving-ipc-client-impl.ts";
import { App } from "../../src/tui/App.tsx";
import { systemClock } from "../../src/tui/clock.ts";
import { IpcContext } from "../../src/tui/ipc-context.ts";
import { silentLogger } from "../../src/tui/testing/context.ts";

const SIZE = { isTTY: true, columns: 120, rows: 40 };
const originals = new Map<string, PropertyDescriptor | undefined>();
const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(() => {
  for (const [key, value] of Object.entries(SIZE)) {
    originals.set(key, Object.getOwnPropertyDescriptor(process.stdout, key));
    Object.defineProperty(process.stdout, key, { value, configurable: true });
  }
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const [key, original] of originals) {
    if (original === undefined) Reflect.deleteProperty(process.stdout, key);
    else Object.defineProperty(process.stdout, key, original);
  }
});

async function until(what: string, done: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

test.each([
  ["a", true],
  ["r", false],
] as const)(
  "'%s' in the approval box reaches the gateway as approved=%p",
  async (key, approved) => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-tui-consent-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, "data"));
    const listenPath =
      platform() === "win32"
        ? String.raw`\\.\pipe\nimbus-tui-consent-` + randomUUID()
        : join(root, "g.sock");
    const server = createIpcServer({
      listenPath,
      vault: new MockVault(),
      version: "0.0.0-test",
      dataDir: join(root, "data"),
      configDir: join(root, "config"),
    });
    let answer: unknown;
    server.setAgentInvokeHandler(async (ctx) => {
      answer = await server.consent.requestConsent(ctx.clientId, {
        requestId: randomUUID(),
        prompt: "Merge PR 7?",
        actionType: "github.pr.merge",
      });
      return { reply: "done" };
    });
    await server.start();
    cleanups.push(() => server.stop());
    const client = new ProvingIpcClient(listenPath, { keyPath: join(root, "unused.key") });
    await client.connect();
    cleanups.push(() => client.disconnect());

    // An approving key counts only once the box has been on screen for a while: the clock jumps there.
    let ahead = 0;
    const clock = { ...systemClock, now: () => systemClock.now() + ahead };
    const ink = render(
      <IpcContext.Provider value={{ client, logger: silentLogger }}>
        <App historyPath={join(root, "history.json")} onExit={() => undefined} clock={clock} />
      </IpcContext.Provider>,
    );
    cleanups.push(() => ink.unmount());
    const frame = (): string => ink.lastFrame() ?? "";

    await until("the first frame", () => frame().includes("> "));
    ink.stdin.write("merge it\r");
    await until("the box", () => frame().includes("Approve (a)"));
    expect(frame()).toContain("Merge PR 7?");
    ahead = 2_000;
    ink.stdin.write(key);
    await until("the gateway's answer", () => answer !== undefined);
    expect(answer).toEqual({ approved, answerSource: "human" });
    await until("the outcome line", () =>
      frame().includes(`${approved ? "✓ approved" : "✗ rejected"} github.pr.merge`),
    );
    expect(frame()).not.toContain("Approve (a)");
  },
  30_000,
);
