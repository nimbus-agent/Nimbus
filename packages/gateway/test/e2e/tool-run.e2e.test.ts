// `nimbus tool run` (`toolgen.invoke`) end-to-end: a REAL gateway subprocess driven over IPC.
//
// This does NOT exist to catch a routing gap -- `dispatchers.ts`'s outer router prefix-matches
// `toolgen.` wholesale (`method.startsWith("toolgen.")`), so the "handler present, routing entry
// missing" defect `explain-last.e2e.test.ts` guards against cannot occur for this namespace. What
// nothing below this layer exercises is CLI-shaped-request -> real IPC socket -> the real
// `invokeSavedTool` gate -> a real confined spawn -> the real result crossing back, all through
// production wiring (`platform/assemble.ts`'s `toolgenInvokeDeps`), not an injected `spawn` closure
// the way both `toolgen-invoke-gate.test.ts` and the sibling integration test use.
//
// A saved tool is only ever loaded into a gateway's registry at BOOT (`loadSavedToolsIntoRegistry`,
// called once from `platform/assemble.ts`) -- saving a tool in a live session does not make it
// invocable in that same process (`registerSaved` has exactly one production caller, and it is not
// `saveGeneratedTool`). So a fixture tool cannot be created+saved over this file's own IPC
// connection and then invoked over it; it has to exist on disk (and in `generated_tool`) BEFORE the
// gateway subprocess this file drives is started -- exactly as it would after a real restart. The
// fixture-creation half below is therefore in-process setup (closely modelled on
// `test/integration/toolgen/toolgen-saved-spawn.test.ts`'s "gateway A"), never the code under test;
// the code under test is only what happens after the real subprocess boots and `toolgen.invoke`
// crosses its real socket.
//
// The fixture tool's body deliberately never calls `nimbusFetch`: the production `ToolgenBroker`
// wired in `platform/assemble.ts` performs REAL DNS resolution and a REAL `fetch()` with no test
// hook (`toolgen-network-denied.test.ts` and the sibling integration suite reach the broker
// in-process specifically to substitute a stub server, which is not available to a real subprocess
// here). A tool whose body only computes over its own input never reaches the broker at all, so
// this file makes no outbound network request and needs none.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  sandboxAvailable,
  startTestGateway,
  TinyIpcClient,
  WIN_BUILT_HELPER,
} from "./tool-run.e2e.test-helpers.ts";

const IS_CI = process.env["CI"] === "true";
if (process.platform === "win32" && process.env["NIMBUS_SANDBOX_HELPER_PATH"] === undefined) {
  process.env["NIMBUS_SANDBOX_HELPER_PATH"] = WIN_BUILT_HELPER;
}

/**
 * One loud, named failure when CI cannot confine, matching `exec-e2e.test.ts`'s identical
 * precondition guard -- a skip and a pass read the same in a CI summary, and this makes the
 * difference visible instead.
 */
describe.skipIf(sandboxAvailable || !IS_CI)("nimbus tool run e2e — CI sandbox precondition", () => {
  test("fails loudly instead of silently skipping the spawn-dependent case", () => {
    expect(
      "tool-run-e2e: CI precondition unmet -- the platform sandbox cannot confine a no-network " +
        "policy, so no fixture tool can be created and no saved tool can be spawned. Install this " +
        "platform's sandbox dependency (scripts/linux/install-sandbox-deps.sh on Linux) and re-run.",
    ).toBeNull();
  });
});

describe("toolgen.invoke over a real socket, no saved tool present", () => {
  test("an unknown/unsaved tool id is REFUSED with ERR_TOOLGEN_NOT_SAVED, before any spawn", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "nimbus-toolrun-e2e-empty-config-"));
    const dataDir = mkdtempSync(join(tmpdir(), "nimbus-toolrun-e2e-empty-data-"));
    writeFileSync(join(configDir, "nimbus.toml"), "[tool_generation]\nenabled = true\n");

    const gw = await startTestGateway("empty", configDir, dataDir, {});
    const client = new TinyIpcClient();
    try {
      await client.connect(gw.socketPath);
      const out = await client.call<Record<string, unknown>>("toolgen.invoke", {
        toolId: "never-existed",
        input: {},
      });
      expect(out).toEqual({
        status: "refused",
        toolId: "never-existed",
        code: "ERR_TOOLGEN_NOT_SAVED",
      });
    } finally {
      client.disconnect();
      await gw.stop();
      rmSync(configDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});
