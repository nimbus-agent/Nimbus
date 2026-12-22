// Phase 12 slice 5 (T8): the triage executor factory throws until `gateway-main.ts` binds it, and the boot
// file binds it only on a gateway that is not demo-rooted (I41), with a human-only consent coordinator.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readSplitModule } from "../../test/helpers/security-invariants.ts";
import type { ToolExecutor } from "../engine/executor.ts";
import {
  createSecurityTriageExecutorSlot,
  NO_SECURITY_TRIAGE_EXECUTOR,
} from "./security-triage-executor-slot.ts";

const read = (rel: string): string => readFileSync(join(import.meta.dir, "..", rel), "utf8");

describe("the security triage executor slot", () => {
  test("throws and is not ready until bound; then hands each call its own client and observer", () => {
    const slot = createSecurityTriageExecutorSlot();
    expect(slot.ready()).toBe(false);
    expect(() => slot.make({ clientId: "c", onNonHuman: () => {}, onAsk: () => {} })).toThrow(
      NO_SECURITY_TRIAGE_EXECUTOR,
    );
    const seen: string[] = [];
    const fake = {} as ToolExecutor;
    slot.bind(({ clientId }) => {
      seen.push(clientId);
      return fake;
    });
    expect(slot.ready()).toBe(true);
    expect(slot.make({ clientId: "c1", onNonHuman: () => {}, onAsk: () => {} })).toBe(fake);
    expect(seen).toEqual(["c1"]);
  });

  test("the platform exposes the slot's bind and make; assemble builds exactly one slot", () => {
    const asm = read("platform/assemble.ts");
    expect(asm.match(/createSecurityTriageExecutorSlot\(\)/g)).toHaveLength(1);
    expect(asm).toContain("bindSecurityTriageExecutor: securityTriage.bind,");
    expect(asm).toContain("securityTriageExecutor: securityTriage.make,");
  });

  test("gateway-main binds it only on a non-demo gateway, with human-only consent on the asking client (I41, I20)", async () => {
    const main = read("gateway-main.ts");
    const bind = main.indexOf("platform.bindSecurityTriageExecutor(");
    expect(bind).toBeGreaterThan(-1);
    // Once over the entry file and every module split out of it.
    const whole = await readSplitModule("packages/gateway/src/gateway-main.ts");
    expect(whole.split("platform.bindSecurityTriageExecutor(")).toHaveLength(2);
    // The enclosing block is the demo guard (the last `if (` before the binding).
    const guard = main.lastIndexOf("if (", bind);
    expect(main.slice(guard, guard + 40)).toContain("if (platform.paths.demo !== true) {");
    expect(main.slice(guard, bind)).not.toContain("\n  }\n");
    const call = main.slice(bind, main.indexOf("\n    );", bind));
    expect(call).toContain("buildSecurityTriageExecutor(");
    expect(call).toContain(
      // The ask observer wraps the human-only channel; it only reports that a prompt was asked.
      "consentCoordinator: observeAsks(humanOnlyConsent(platform.ipc.consent, onNonHuman), onAsk)",
    );
    expect(call).not.toContain("delegation");
    expect(call).not.toContain("standing");
  });
});
