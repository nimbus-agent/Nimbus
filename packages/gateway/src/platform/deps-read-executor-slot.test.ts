// Phase 12 slice 7 (I66): the deps read handle is undefined until `gateway-main.ts` binds it, and the boot file binds
// it only on a gateway that is not demo-rooted (I41), from the never-asked builder and the platform's Vault.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readSplitModule } from "../../test/helpers/security-invariants.ts";
import type { DepsReadHandle } from "../engine/deps-read-executor.ts";
import { createDepsReadExecutorSlot } from "./deps-read-executor-slot.ts";

const read = (rel: string): string => readFileSync(join(import.meta.dir, "..", rel), "utf8");

describe("the deps read executor slot", () => {
  test("is empty and not ready until bound; then hands back the bound handle", () => {
    const slot = createDepsReadExecutorSlot();
    expect(slot.ready()).toBe(false);
    expect(slot.current()).toBeUndefined();
    const handle: DepsReadHandle = {
      executor: { execute: async () => ({ status: "ok", result: null }) },
      githubIsDotcom: async () => true,
    };
    slot.bind(handle);
    expect(slot.ready()).toBe(true);
    expect(slot.current()).toBe(handle);
  });

  test("assemble builds exactly one slot and puts it on the IPC options and the platform services", () => {
    const asm = read("platform/assemble.ts");
    expect(asm.match(/createDepsReadExecutorSlot\(\)/g)).toHaveLength(1);
    expect(asm).toContain("ipcOpts.depsRead = depsRead;");
    expect(asm).toMatch(/\n {4}depsRead,\n/);
  });

  test("gateway-main binds it once, only on a non-demo gateway, from the never-asked builder (I41, I20)", async () => {
    const main = read("gateway-main.ts");
    const bind = main.indexOf("platform.depsRead.bind(");
    expect(bind).toBeGreaterThan(-1);
    // Once over the entry file and every module split out of it.
    const whole = await readSplitModule("packages/gateway/src/gateway-main.ts");
    expect(whole.split("platform.depsRead.bind(")).toHaveLength(2);
    const guard = main.lastIndexOf("if (", bind);
    expect(main.slice(guard, guard + 40)).toContain("if (platform.paths.demo !== true) {");
    expect(main.slice(guard, bind)).not.toContain("\n  }\n");
    const call = main.slice(bind, main.indexOf("\n", bind));
    expect(call).toBe(
      "platform.depsRead.bind(buildDepsReadHandle({ ...ownerWriteArgs(), vault: platform.vault }));",
    );
  });
});
