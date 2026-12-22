import { describe, expect, test } from "bun:test";
import { signTrustStatement } from "@nimbus-dev/registry-format";
import nacl from "tweetnacl";
import { recordTrustStatements } from "../trust/trust-store.ts";
import { collectRegistryUpdates } from "./registry-update-source.ts";
import {
  setupRegistryUpdateSourceTests,
  signal,
} from "./testing/registry-update-source.test-helpers.ts";

const fixture = setupRegistryUpdateSourceTests();
const { buildRegistry, addRegistry, deps, row, ledger } = fixture;

describe("collectRegistryUpdates never offers a blocked version (I48)", () => {
  const NIMBUS_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 80);
  const NIMBUS_KEY = Buffer.from(nacl.sign.keyPair.fromSeed(NIMBUS_SEED).publicKey).toString(
    "base64",
  );
  async function takedown(id: string, versions: string[]): Promise<void> {
    const s = await signTrustStatement(
      {
        kind: "extension.takedown",
        issuedAt: "2026-10-26T12:00:00Z",
        signerKey: NIMBUS_KEY,
        extensionId: id,
        publisherId: "acme",
        versions,
        reason: "malware",
      },
      NIMBUS_SEED,
    );
    recordTrustStatements(fixture.db, [s], { kind: "feed", nimbusRootKey: NIMBUS_KEY }, 1);
  }

  test("a taken-down newest version is skipped for the clean one below it", async () => {
    const dir = await buildRegistry("main", {
      "com.a": [{ version: "1.0.0" }, { version: "1.0.9" }, { version: "1.1.0" }],
    });
    addRegistry("main", dir, true);
    await takedown("com.a", ["1.1.0"]);
    const out = await collectRegistryUpdates(deps(), [row("com.a", "main")], signal);
    expect(out.updates.map((u) => u.toVersion)).toEqual(["1.0.9"]);
  });

  test("an installed taken-down version is offered the clean NEWER one, never a downgrade", async () => {
    const dir = await buildRegistry("main", {
      "com.a": [{ version: "1.0.9" }, { version: "1.1.0" }, { version: "1.1.1" }],
    });
    addRegistry("main", dir, true);
    await takedown("com.a", ["1.1.0"]);
    const onTakenDown = await collectRegistryUpdates(
      deps(),
      [row("com.a", "main", { version: "1.1.0" })],
      signal,
    );
    expect(onTakenDown.updates.map((u) => u.toVersion)).toEqual(["1.1.1"]);
    await takedown("com.a", ["1.1.1"]);
    const nothingNewer = await collectRegistryUpdates(
      deps(),
      [row("com.a", "main", { version: "1.1.0" })],
      signal,
    );
    expect(nothingNewer.updates).toEqual([]);
    expect(ledger("registry.manifest")).toBe(1);
  });
});

/** A registry-signed score of `passed` of `cases`, as the index carries it. */
function scored(passed: number, cases: number): Record<string, unknown> {
  return {
    scorer: 1,
    score: Math.floor((passed * 100) / cases),
    cases,
    passed,
    rubrics: {
      exact: { cases, passed },
      "json-match": { cases: 0, passed: 0 },
      "one-of": { cases: 0, passed: 0 },
    },
  };
}

describe("collectRegistryUpdates reads the score change from the index it already verified", () => {
  test("both versions scored: the update carries both sides, and no fetch is added", async () => {
    const dir = await buildRegistry("main", {
      "com.a": [
        { version: "1.0.0", quality: scored(92, 100) },
        { version: "1.2.0", quality: scored(71, 100) },
      ],
    });
    addRegistry("main", dir, true);
    const out = await collectRegistryUpdates(deps(), [row("com.a", "main")], signal);
    expect(out.updates[0]?.qualityChange).toEqual({
      state: "compared",
      from: { score: 92, cases: 100, passed: 92 },
      to: { score: 71, cases: 100, passed: 71 },
      delta: -21,
      text: "quality 92 → 71 (-21)",
    });
    expect(ledger("registry.index")).toBe(1);
    expect(ledger("registry.manifest")).toBe(1);
  });

  test("an unscored candidate is stated as not compared", async () => {
    const dir = await buildRegistry("main", {
      "com.a": [{ version: "1.0.0", quality: scored(9, 10) }, { version: "1.2.0" }],
    });
    addRegistry("main", dir, true);
    const out = await collectRegistryUpdates(deps(), [row("com.a", "main")], signal);
    expect(out.updates[0]?.qualityChange).toMatchObject({
      state: "not-compared",
      why: "candidate-unscored",
    });
  });
});
