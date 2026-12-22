import { describe, expect, test } from "bun:test";
import { RegistryError } from "@nimbus-dev/registry-format";
import { ExtensionInstallNotApprovedError, rollbackFailuresOf } from "../install-from-local.ts";
import { TrustBlockError } from "../trust/trust-blocks.ts";
import { dependencyFailurePhase, phasedError, registryInstallFailure } from "./install-failures.ts";

const blocked = new TrustBlockError("ERR_EXTENSION_TAKEN_DOWN", "taken down", []);
const leftBehind = [{ id: "com.example.dep", step: "files", error: "EBUSY" }];

describe("registryInstallFailure", () => {
  test("registry, approval and trust refusals are reported as they are", () => {
    for (const e of [
      new RegistryError("ERR_REGISTRY_AMBIGUOUS", "two"),
      new ExtensionInstallNotApprovedError("com.example.x"),
      blocked,
    ]) {
      expect(registryInstallFailure(e)).toBe(e);
    }
  });

  test("anything else becomes an install refusal that keeps its cause and its rollback failures", () => {
    const cause = Object.assign(new Error("disk full"), { rollbackFailures: leftBehind });
    const out = registryInstallFailure(cause) as RegistryError;
    expect(out.code).toBe("ERR_REGISTRY_INSTALL_REFUSED");
    expect(out.message).toContain("disk full");
    expect(out.cause).toBe(cause);
    expect(rollbackFailuresOf(out)).toEqual(rollbackFailuresOf(cause));
  });

  test("a thrown non-error is carried as text", () => {
    const out = registryInstallFailure("boom") as RegistryError;
    expect(out.message).toContain("boom");
    expect(rollbackFailuresOf(out)).toEqual([]);
  });
});

describe("phasedError", () => {
  test("prefixes the phase and keeps what the rollback could not undo", () => {
    const cause = Object.assign(new Error("no space"), { rollbackFailures: leftBehind });
    const out = phasedError("download_failed", cause);
    expect(out.message).toBe("download_failed: no space");
    expect(rollbackFailuresOf(out)).toEqual(rollbackFailuresOf(cause));
    expect(phasedError("x", "text").message).toBe("x: text");
  });
});

describe("dependencyFailurePhase", () => {
  test("names the audit phase of each kind of failure", () => {
    expect(dependencyFailurePhase(blocked)).toBe("trust_blocked");
    expect(dependencyFailurePhase(new RegistryError("ERR_REGISTRY_INSTALL_REFUSED", "x"))).toBe(
      "update_conflicts",
    );
    expect(dependencyFailurePhase(new RegistryError("ERR_REGISTRY_HASH_MISMATCH", "x"))).toBe(
      "signature_failed",
    );
    expect(dependencyFailurePhase(new Error("x"))).toBe("signature_failed");
  });
});
