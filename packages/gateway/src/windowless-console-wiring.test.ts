import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * `ensureWindowlessConsole()` only helps if it runs before anything can start a child, and its own
 * holder only gets a console with no window if it inherits no stream. Both are one-line facts that
 * no behavioural test of the function can see, so they are pinned on the source.
 */
const read = (rel: string): string => readFileSync(join(import.meta.dir, rel), "utf8");

describe("windowless console wiring", () => {
  const index = read("index.ts");

  test("the gateway role awaits it before the gateway graph is imported", () => {
    const call = index.indexOf("await ensureWindowlessConsole();");
    const gateway = index.indexOf('await import("./gateway-main.ts")');
    expect(call).toBeGreaterThan(-1);
    expect(gateway).toBeGreaterThan(call);
    // In the gateway branch, not in a role branch above it.
    expect(call).toBeGreaterThan(index.lastIndexOf("} else {"));
  });

  test("the holder role is dispatched from the entry and ends the process", () => {
    const branch = index.indexOf("sentinel === ROLE_SENTINELS.consoleHolder");
    expect(branch).toBeGreaterThan(-1);
    const body = index.slice(branch, index.indexOf("} else {", branch));
    expect(body).toContain("await runConsoleHolderRole();");
    expect(body).toContain("process.exit(0);");
  });

  test("the holder is started hidden, with no inherited stream and the scoped environment", () => {
    const source = read("platform/win32-console.ts");
    const start = source.indexOf("export function spawnHolder(");
    const body = source.slice(start, source.indexOf("\n}\n", start));
    expect(body).toContain('selfSpawn("consoleHolder")');
    expect(body).toContain('stdio: ["pipe", "pipe", "ignore"]');
    expect(body).toContain("windowsHide: true");
    expect(body).toContain("env: extensionProcessEnv({})");
    expect(body).not.toContain("inherit");
  });
});
