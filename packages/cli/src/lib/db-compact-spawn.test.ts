import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";

import { type DbCompactSpawnDeps, runDbCompact } from "./db-compact-spawn.ts";

function deps(end: (child: EventEmitter) => void, calls: unknown[][] = []): DbCompactSpawnDeps {
  return {
    resolveLaunch: () => ({ ok: true, cmd: ["gateway", "entry.ts"], cwd: "here" }),
    spawn: ((...args: unknown[]) => {
      calls.push(args);
      const child = new EventEmitter();
      queueMicrotask(() => end(child));
      return child;
    }) as unknown as DbCompactSpawnDeps["spawn"],
  };
}

test("runs the gateway's own executable in the compact role and gives its exit code", async () => {
  const calls: unknown[][] = [];
  expect(await runDbCompact(deps((c) => c.emit("close", 0), calls))).toBe(0);
  expect(calls[0]?.slice(0, 2)).toEqual(["gateway", ["entry.ts", "__nimbus-db-compact"]]);
  expect(calls[0]?.[2]).toMatchObject({ cwd: "here", windowsHide: true, stdio: "inherit" });
  expect(await runDbCompact(deps((c) => c.emit("close", null)))).toBe(1);
});

test("an executable that is missing or cannot start is an error", async () => {
  await expect(
    runDbCompact({
      ...deps(() => {}),
      resolveLaunch: () => ({ ok: false, message: "no gateway" }),
    }),
  ).rejects.toThrow("no gateway");
  await expect(runDbCompact(deps((c) => c.emit("error", new Error("ENOENT"))))).rejects.toThrow(
    "ENOENT",
  );
});
