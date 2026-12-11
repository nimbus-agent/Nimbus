import { expect, test } from "bun:test";

import { identifyRecordedGateway } from "./stop.ts";

// Phase 9 slice 7b: `nimbus update` counts only a pid that IS the gateway as running, so a stale
// gateway.json whose pid now belongs to another process neither blocks nor stalls the update.
test("a pid that belongs to another live process is foreign, not the gateway", async () => {
  const cmd = process.platform === "win32" ? ["ping", "-n", "30", "127.0.0.1"] : ["sleep", "30"];
  const other = Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
  try {
    await Bun.sleep(300);
    expect((await identifyRecordedGateway(other.pid)).kind).toBe("foreign");
  } finally {
    other.kill();
  }
}, 30_000);

test("a pid that is not a process id is unknown, never signalled", async () => {
  expect((await identifyRecordedGateway(0)).kind).toBe("unknown");
  expect((await identifyRecordedGateway(-1)).kind).toBe("unknown");
});
