import { describe, expect, test } from "bun:test";
import {
  certChecks,
  inventoryRows,
  patChecks,
  workflowRows,
} from "./check-secret-health/inputs.ts";

describe("patChecks", () => {
  test("reads each token from its own variable and asks WINGET_PAT for both scopes", () => {
    const checks = patChecks({ WINGET_PAT: "w", SCORECARD_TOKEN: "s" });
    expect(checks.map((c) => [c.env, c.token])).toEqual([
      ["WINGET_PAT", "w"],
      ["NIMBUS_CHECKS_TOKEN", undefined],
      ["SCORECARD_TOKEN", "s"],
    ]);
    expect(checks[0]?.strategy).toEqual({ kind: "scopes", required: ["public_repo", "workflow"] });
  });
});

describe("certChecks", () => {
  test("marks a certificate present only when its secret is set and not empty", () => {
    const checks = certChecks({ GPG_SIGNING_SUBKEY: "key", APPLE_CERT_P12_BASE64: "" });
    expect(checks.map((c) => [c.name, c.present])).toEqual([
      ["GPG_SIGNING_SUBKEY", true],
      ["WINDOWS_CERT_PFX_BASE64", false],
      ["APPLE_CERT_P12_BASE64", false],
    ]);
    expect(checks.map((c) => c.passwordEnv)).toEqual([
      "GPG_PASSPHRASE",
      "WINDOWS_CERT_PASSWORD",
      "APPLE_CERT_PASSWORD",
    ]);
  });
});

describe("workflowRows", () => {
  test("gives a row for the App mint and one per published package", () => {
    const rows = workflowRows({ SDK_VERSION: "4.1.0", SDK_PROVENANCE_DETAIL: "attested" });
    expect(rows.map((r) => [r.name, r.kind])).toEqual([
      ["RELEASE_BOT_APP", "pat"],
      ["@nimbus-dev/sdk", "provenance"],
      ["@nimbus-dev/client", "provenance"],
    ]);
    expect(rows[1]?.detail).toContain("4.1.0");
  });
});

describe("inventoryRows", () => {
  test("says the inventory was not checked when no auditor token was passed", async () => {
    const rows = await inventoryRows("", () => {
      throw new Error("must not enumerate");
    });
    expect(rows).toEqual([expect.objectContaining({ status: "audit-overdue" })]);
  });

  test("reports each enumeration failure ahead of the audit of what was read", async () => {
    const rows = await inventoryRows("token", async () => ({
      secrets: [],
      errors: ["repo x: HTTP 403"],
    }));
    expect(rows[0]).toEqual({
      name: "inventory",
      kind: "inventory",
      status: "undocumented",
      detail: "enumeration failed: repo x: HTTP 403 — inventory is incomplete, treat as unverified",
    });
    // Nothing was listed, so every registered credential shows up after it.
    expect(rows.length).toBeGreaterThan(1);
  });
});
