import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  LIVENESS_FILE,
  type LivenessFile,
  publisherKeyFingerprint,
  signLivenessFile,
} from "@nimbus-dev/registry-format";
import nacl from "tweetnacl";
import { assertInstalled } from "../../../test/helpers/assert-installed.ts";
import { listExtensions } from "../../automation/extension-store.ts";
import { consentDisplayPayload } from "../../engine/executor.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { encodeBase64 } from "../../util/base64.ts";
import type { ExtensionInstallApprovalRequest } from "../install-from-local.ts";
import { resignIndex } from "./__fixtures__/build-test-registry.ts";
import {
  fetchVerifiedRegistryPackage,
  installFromRegistry,
  installVerifiedRegistryPackage,
} from "./install-from-registry.ts";
import { readInstalledProvenance } from "./installed-provenance.ts";
import { getExtensionSource } from "./registry-store.ts";
import { ID, setupInstallFromRegistryTests } from "./testing/install-from-registry.test-helpers.ts";

const fixture = setupInstallFromRegistryTests();
const { setup, deps, resetInstalled } = fixture;

describe("installFromRegistry", () => {
  test("installs from a local-folder registry and records source registry, fingerprint, channel", async () => {
    await setup([{ version: "1.0.0" }]);
    const out = await installFromRegistry(deps(), { id: ID });
    expect(out.id).toBe(ID);
    assertInstalled(out);
    expect(out.sourceRegistry).toBe("main");
    expect(existsSync(join(fixture.extensionsDir, ID, "dist", "index.js"))).toBe(true);
    expect(getExtensionSource(fixture.db, ID)).toEqual({
      registry: "main",
      rootFingerprint: publisherKeyFingerprint(fixture.reg.rootKey),
      channel: "stable",
    });
    expect(out.entryHash).toBe(fixture.reg.entryHashOf("1.0.0"));
    expect(fixture.fetchCalls).toBe(0);
  });

  test("the prompt shows the registry's provenance only when the signed manifest names its repository (PR 4c)", async () => {
    const provenance = {
      sourceRepository: "example/tool",
      commit: "c".repeat(40),
      workflow: ".github/workflows/release.yml@refs/tags/v1.0.0",
      runner: "github-hosted" as const,
      verifiedAt: "2026-10-01T00:00:00Z",
    };
    const withProvenance = (): void => {
      const path = join(fixture.regDir, "index.json");
      const index = JSON.parse(readFileSync(path, "utf8")) as {
        extensions: Record<string, { versions: Record<string, Record<string, unknown>> }>;
      };
      const v = index.extensions[ID]?.versions["1.0.0"] as Record<string, unknown>;
      v["provenance"] = provenance;
      resignIndex(path, index as unknown as Record<string, unknown>);
    };
    await setup([{ version: "1.0.0" }], { manifestExtra: { repository: "example/tool" } });
    withProvenance();
    await installFromRegistry(deps(), { id: ID });
    expect(fixture.asked[0]?.provenance).toEqual(provenance);
    expect(fixture.asked[0]?.provenanceNote).toBe(
      "Provenance verified by main: built from example/tool at cccccccccccc by .github/workflows/release.yml@refs/tags/v1.0.0",
    );
    // The same recorded provenance under a manifest naming another repository: not shown.
    resetInstalled();
    rmSync(fixture.regDir, { recursive: true, force: true });
    fixture.db.run("DELETE FROM extension_registry");
    fixture.asked = [];
    await setup([{ version: "1.0.0" }], { manifestExtra: { repository: "evil/tool" } });
    withProvenance();
    await installFromRegistry(deps(), { id: ID });
    expect(fixture.asked[0]?.provenance).toBeUndefined();
    expect(fixture.asked[0]?.provenanceNote).toBeUndefined();
  });

  test("a published Sigstore bundle is re-checked offline; every outcome is one line, never a refusal", async () => {
    // The suite runs at V77; slice 2's columns arrive at V105.
    runIndexedSchemaMigrations(fixture.db, 105);
    // The real cli/cli bundle: it verifies against the baked roots, but names cli/cli's tarball,
    // not this test package, so the most it can reach here is `subject_mismatch` (on a runtime
    // whose EC verify works; `signature_unverified` on Bun before 1.4). The verified outcome over
    // the matching tarball is proved in provenance-verify.test.ts.
    const bundleText = readFileSync(
      join(import.meta.dir, "__fixtures__", "provenance", "cli-cli-2.105.0-slsa.json"),
      "utf8",
    );
    const provenance = {
      sourceRepository: "cli/cli",
      commit: "e1219499a578b69e3437adaa31cd60614e23c802",
      workflow: ".github/workflows/deployment.yml@refs/heads/trunk",
      runner: "github-hosted" as const,
      verifiedAt: "2026-11-18T00:30:00Z",
    };
    const bundlePath = `extensions/${ID}/1.0.0/provenance.json`;
    const publish = (opts: { file?: string; sha256?: string; ref?: boolean }): void => {
      const path = join(fixture.regDir, "index.json");
      const index = JSON.parse(readFileSync(path, "utf8")) as {
        extensions: Record<string, { versions: Record<string, Record<string, unknown>> }>;
      };
      const v = index.extensions[ID]?.versions["1.0.0"] as Record<string, unknown>;
      const fileText = opts.file ?? bundleText;
      v["provenance"] =
        opts.ref === false
          ? provenance
          : {
              ...provenance,
              bundle: bundlePath,
              bundleSha256: opts.sha256 ?? createHash("sha256").update(fileText).digest("hex"),
            };
      if (opts.file !== "") writeFileSync(join(fixture.regDir, bundlePath), fileText);
      resignIndex(path, index as unknown as Record<string, unknown>);
    };
    const run = async (opts: Parameters<typeof publish>[0]) => {
      resetInstalled();
      rmSync(fixture.regDir, { recursive: true, force: true });
      fixture.db.run("DELETE FROM extension_registry");
      fixture.asked = [];
      await setup([{ version: "1.0.0" }], { manifestExtra: { repository: "cli/cli" } });
      publish(opts);
      const out = await installFromRegistry(deps(), { id: ID });
      expect(out.id).toBe(ID);
      return fixture.asked[0];
    };
    const base =
      "Provenance verified by main: built from cli/cli at e1219499a578 by .github/workflows/deployment.yml@refs/heads/trunk";

    const fetched = await run({});
    expect(["subject_mismatch", "signature_unverified"]).toContain(
      fetched?.provenanceRecheck?.status === "unverified" ? fetched.provenanceRecheck.reason : "",
    );
    expect(fetched?.provenanceNote?.startsWith(`${base}; not re-verified offline: `)).toBe(true);
    // Slice 2: the installed copy keeps the same sentence, and the bundle (it matched the index).
    expect(readInstalledProvenance(fixture.db, ID, "1.0.0")).toMatchObject({
      note: fetched?.provenanceNote,
      bundleStored: true,
    });

    const tampered = await run({ sha256: "0".repeat(64) });
    expect(tampered?.provenanceRecheck).toEqual({
      status: "unverified",
      reason: "bundle_hash_mismatch",
    });
    expect(tampered?.provenanceNote).toBe(
      `${base}; not re-verified offline: the attestation does not match the signed index`,
    );
    // A bundle that did not match the index is never kept.
    expect(readInstalledProvenance(fixture.db, ID, "1.0.0")?.bundleStored).toBe(false);

    const missing = await run({ file: "", sha256: "a".repeat(64) });
    expect(missing?.provenanceRecheck).toEqual({
      status: "unverified",
      reason: "bundle_unavailable",
    });

    // No bundle reference: the line reads exactly as before, and no re-check is carried.
    const none = await run({ ref: false });
    expect(none?.provenanceNote).toBe(base);
    expect(none?.provenanceRecheck).toBeUndefined();
    expect(readInstalledProvenance(fixture.db, ID, "1.0.0")).toMatchObject({
      note: base,
      bundleStored: false,
    });
  });

  test("the approval states the evidence for the package, and it survives the consent redaction", async () => {
    await setup([{ version: "1.0.0" }]);
    await installFromRegistry(deps(), { id: ID });
    const req = fixture.asked[0] as ExtensionInstallApprovalRequest & Record<string, unknown>;
    expect(req["baseline"]).toBe("no baseline check published");
    expect(req["tested"]).toBe("not evaluated");
    expect(String(req["history"])).toStartWith("first published ");
    expect(String(req["history"])).toContain("(recorded by main)");
    expect(req["checked"]).toBe("no checks published");
    expect(req["evidenceScope"]).toBeUndefined();
    const shown = consentDisplayPayload({
      type: "extension.install",
      payload: { ...req },
    }) as Record<string, unknown>;
    expect(shown["baseline"]).toBe(req["baseline"]);
    expect(shown["tested"]).toBe(req["tested"]);
    expect(shown["history"]).toBe(req["history"]);
    expect(shown["checked"]).toBe(req["checked"]);
  });

  test("an explicit older version states ITS score, with the no-network suffix for a declared network", async () => {
    const quality = {
      scorer: 1,
      score: 66,
      cases: 3,
      passed: 2,
      rubrics: {
        exact: { cases: 1, passed: 1 },
        "json-match": { cases: 1, passed: 1 },
        "one-of": { cases: 1, passed: 0 },
      },
    };
    await setup([{ version: "1.0.0", quality }, { version: "2.0.0" }], {
      manifestExtra: {
        permissions: { network: ["api.example.com"], filesystem: { read: [], write: [] } },
      },
    });
    await installFromRegistry(deps(), { id: ID, version: "1.0.0" });
    const req = fixture.asked[0] as ExtensionInstallApprovalRequest & Record<string, unknown>;
    expect(req["tested"]).toBe(
      "2 of 3 cases passed (66/100), tests by the publisher, measured by main; tests ran with no network",
    );
  });

  test("a package without evidence adds no evidence fields (migration-engine.ts installStaged builds such a package)", async () => {
    await setup([{ version: "1.0.0" }]);
    const d = deps();
    const pkg = await fetchVerifiedRegistryPackage(
      d,
      { id: ID },
      join(fixture.tmp, "stage-no-evidence"),
    );
    const { evidence: _evidence, ...bare } = pkg;
    await installVerifiedRegistryPackage(d, bare, "stable");
    const req = fixture.asked[0] as ExtensionInstallApprovalRequest & Record<string, unknown>;
    for (const k of ["baseline", "tested", "history", "checked", "evidenceScope"]) {
      expect(k in req).toBe(false);
    }
  });

  test("prompt payload carries sourceRegistry and rootFingerprint, never a *Key field", async () => {
    await setup([{ version: "1.0.0" }]);
    await installFromRegistry(deps(), { id: ID });
    expect(fixture.asked).toHaveLength(1);
    const req = fixture.asked[0] as ExtensionInstallApprovalRequest;
    expect(req.sourceRegistry).toBe("main");
    expect(req.rootFingerprint).toBe(publisherKeyFingerprint(fixture.reg.rootKey));
    expect(req.publisher?.fingerprint).toBe(publisherKeyFingerprint(fixture.reg.publisherKey));
    const names = [...Object.keys(req), ...Object.keys(req.publisher ?? {})];
    expect(names.filter((n) => n.toLowerCase().includes("key"))).toEqual([]);
  });

  test("a denied approval installs nothing and records no source", async () => {
    await setup([{ version: "1.0.0" }]);
    await expect(installFromRegistry(deps(false), { id: ID })).rejects.toThrow(
      "ERR_EXTENSION_INSTALL_NOT_APPROVED",
    );
    expect(listExtensions(fixture.db)).toHaveLength(0);
    expect(existsSync(join(fixture.extensionsDir, ID))).toBe(false);
  });

  test("tampered package.tgz fails HASH_MISMATCH before extraction", async () => {
    await setup([{ version: "1.0.0" }]);
    const p = join(fixture.regDir, "extensions", ID, "1.0.0", "package.tgz");
    const bytes = readFileSync(p);
    bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0xff;
    writeFileSync(p, bytes);
    await expect(installFromRegistry(deps(), { id: ID })).rejects.toThrow(
      "ERR_REGISTRY_HASH_MISMATCH",
    );
    expect(fixture.asked).toHaveLength(0);
    expect(listExtensions(fixture.db)).toHaveLength(0);
  });
});

describe("installFromRegistry shows the signed liveness checks on the Checked line (I51)", () => {
  const LSEED = Uint8Array.from({ length: 32 }, (_, i) => 150 + i);
  const LKEY = encodeBase64(nacl.sign.keyPair.fromSeed(LSEED).publicKey);

  const checkedOf = (): unknown =>
    (fixture.asked[0] as unknown as Record<string, unknown>)["checked"];

  beforeEach(() => {
    runIndexedSchemaMigrations(fixture.db, 80);
  });

  async function withLivenessKey(): Promise<void> {
    await setup([{ version: "1.0.0" }]);
    const path = join(fixture.regDir, "index.json");
    const index = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    resignIndex(path, { ...index, livenessKey: LKEY });
  }

  function publish(
    sequence: number,
    answered: number,
    over: Record<string, unknown> = {},
  ): Promise<LivenessFile> {
    return signLivenessFile(
      {
        format: 1,
        livenessKey: LKEY,
        sequence,
        generatedAt: "2026-10-18T00:00:00Z",
        nimbusVersion: "10.15.0",
        extensions: {
          [`${ID}@1.0.0`]: { checkedAt: "2026-10-17T00:00:00Z", hosts: { declared: 2, answered } },
        },
        ...over,
      } as Omit<LivenessFile, "signature">,
      LSEED,
    ).then((doc) => {
      writeFileSync(join(fixture.regDir, LIVENESS_FILE), JSON.stringify(doc));
      return doc;
    });
  }

  test("the approval request carries the verified checks", async () => {
    await withLivenessKey();
    await publish(4, 1);
    await installFromRegistry(deps(), { id: ID });
    expect(String(checkedOf())).toStartWith(
      "1 of 2 declared hosts answered (checked 2026-10-17, 1 day ago, with Nimbus 10.15.0, by main)",
    );
  });

  test("a replayed lower sequence and an equal one with other content still install, saying no checks available", async () => {
    await withLivenessKey();
    await publish(4, 1);
    await installFromRegistry(deps(), { id: ID });
    for (const [sequence, answered] of [
      [3, 1],
      [4, 2],
    ] as const) {
      resetInstalled();
      fixture.asked = [];
      await publish(sequence, answered);
      const out = await installFromRegistry(deps(), { id: ID });
      assertInstalled(out);
      expect(fixture.asked).toHaveLength(1);
      expect(checkedOf()).toBe("no checks available");
    }
  });

  test("a liveness read that never answers cannot hold the approval", async () => {
    await withLivenessKey();
    const d = deps();
    const served = (url: string): Response => {
      const path = new URL(url).pathname.slice(1);
      return new Response(readFileSync(join(fixture.regDir, path)));
    };
    d.fetch = {
      ...d.fetch,
      fetchFn: (input: Parameters<typeof fetch>[0]) => {
        const url = String(input);
        if (url.endsWith(LIVENESS_FILE)) return new Promise<Response>(() => undefined);
        return Promise.resolve(served(url));
      },
    };
    d.livenessTimeoutMs = 200;
    fixture.db.run(
      "UPDATE extension_registry SET url = 'https://reg.example/' WHERE name = 'main'",
    );
    const started = Date.now();
    await installFromRegistry(d, { id: ID });
    expect(Date.now() - started).toBeLessThan(1200);
    expect(checkedOf()).toBe("no checks available");
  });
});
