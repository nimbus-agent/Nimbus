import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIVENESS_FILE, signLivenessFile } from "@nimbus-dev/registry-format";
import nacl from "tweetnacl";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { encodeBase64 } from "../util/base64.ts";
import {
  type FixtureVersion,
  makeRegistry,
  setupRegistryRpcTests,
} from "./testing/registry-rpc.test-helpers.ts";

const scene = setupRegistryRpcTests();
const { call, pin } = scene;

describe("registry.search and registry.info", () => {
  let other: string;
  beforeEach(() => {
    other = mkdtempSync(join(tmpdir(), "nimbus-registry-rpc-b-"));
  });
  afterEach(() => rmSync(other, { recursive: true, force: true }));

  test("info projects each version's registry-measured quality; a malformed one never fails the call", async () => {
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
    makeRegistry(scene.tmp, {
      "acme.tool": {
        publisherId: "acme",
        versions: [
          { version: "1.0.0", channel: "stable", name: "Tool" },
          { version: "1.1.0", channel: "stable", name: "Tool", quality },
          { version: "1.2.0", channel: "stable", name: "Tool", quality: { ...quality, score: 99 } },
        ],
      },
    });
    pin("main", scene.tmp);
    const out = (await call("registry.info", { id: "acme.tool", registry: "main" })) as {
      value: { versions: Array<Record<string, unknown>> };
    };
    const [v120, v110, v100] = out.value.versions;
    expect(v120?.["quality"]).toBeNull();
    expect(v120?.["qualityInvalid"]).toBe("quality.score does not match passed and cases");
    expect(v110?.["quality"]).toEqual({ score: 66, cases: 3, passed: 2 });
    expect(v110).not.toHaveProperty("qualityInvalid");
    expect(v100?.["quality"]).toBeNull();
    expect(v100).not.toHaveProperty("qualityInvalid");
  });

  test("info carries the newest manifest's funding and license; reportOnly does not", async () => {
    makeRegistry(scene.tmp, {
      "acme.tool": {
        publisherId: "acme",
        versions: [
          { version: "1.0.0", channel: "stable", name: "Tool" },
          {
            version: "1.1.0",
            channel: "stable",
            name: "Tool",
            funding: [{ url: "https://github.com/sponsors/acme", label: "Sponsor" }],
            license: "MIT",
          },
        ],
      },
    });
    pin("main", scene.tmp);
    const full = (await call("registry.info", { id: "acme.tool", registry: "main" })) as {
      value: Record<string, unknown>;
    };
    expect(full.value["funding"]).toEqual([
      { url: "https://github.com/sponsors/acme", label: "Sponsor" },
    ]);
    expect(full.value["license"]).toBe("MIT");
    expect(full.value).not.toHaveProperty("fundingInvalid");
    const report = (await call("registry.info", {
      id: "acme.tool",
      registry: "main",
      reportOnly: true,
    })) as { value: Record<string, unknown> };
    expect(report.value).not.toHaveProperty("funding");
    expect(report.value).not.toHaveProperty("license");
  });

  test("info reports a malformed funding as invalid and a missing license as null", async () => {
    makeRegistry(scene.tmp, {
      "acme.tool": {
        publisherId: "acme",
        versions: [{ version: "1.0.0", channel: "stable", name: "Tool", funding: "nope" }],
      },
    });
    pin("main", scene.tmp);
    const full = (await call("registry.info", { id: "acme.tool", registry: "main" })) as {
      value: Record<string, unknown>;
    };
    expect(full.value["funding"]).toBeNull();
    expect(full.value["fundingInvalid"]).toBe(true);
    expect(full.value["license"]).toBeNull();
  });

  test("info states who tested the newest version, its history and its checks", async () => {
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
    const evidenceOf = async (versions: FixtureVersion[], sequence: number) => {
      makeRegistry(scene.tmp, { "acme.tool": { publisherId: "acme", versions } }, sequence);
      const r = (await call("registry.info", { id: "acme.tool", registry: "main" })) as {
        value: {
          evidence: {
            tested: { text: string };
            history: { text: string };
            checked: { text: string };
          };
        };
      };
      return r.value.evidence;
    };
    pin("main", scene.tmp);
    const v = { channel: "stable" as const, name: "Tool" };
    const scored = await evidenceOf(
      [
        { ...v, version: "1.0.0" },
        { ...v, version: "1.1.0", quality },
      ],
      3,
    );
    expect(scored.tested.text).toBe(
      "2 of 3 cases passed (66/100), tests by the publisher, measured by main; tests ran with no network",
    );
    expect(scored.history.text).toContain("2 versions (recorded by main)");
    expect(scored.checked.text).toBe("no checks published");
    const noNetwork = await evidenceOf([{ ...v, version: "1.0.0", quality, network: [] }], 4);
    expect(noNetwork.tested.text).not.toContain("no network");
    expect((await evidenceOf([{ ...v, version: "1.0.0" }], 5)).tested.text).toBe("not evaluated");
    expect(
      (await evidenceOf([{ ...v, version: "1.0.0", kind: "starter-pack" }], 6)).tested.text,
    ).toBe("not evaluated (a starter pack runs nothing)");
  });

  describe("the Checked line", () => {
    const LSEED = Uint8Array.from({ length: 32 }, (_, i) => 150 + i);
    const LKEY = encodeBase64(nacl.sign.keyPair.fromSeed(LSEED).publicKey);
    const v = { channel: "stable" as const, name: "Tool" };
    const livenessRows = () =>
      (
        scene.db
          .query("SELECT COUNT(*) AS n FROM egress_ledger WHERE method = 'registry.liveness'")
          .get() as {
          n: number;
        }
      ).n;
    const checkedOf = async (): Promise<{ state: string; text: string }> => {
      const r = (await call("registry.info", { id: "acme.tool", registry: "main" })) as {
        value: { evidence: { checked: { state: string; text: string } } };
      };
      return r.value.evidence.checked;
    };

    test("a verified file states the newest version's entry only", async () => {
      runIndexedSchemaMigrations(scene.db, 80);
      pin("main", scene.tmp);
      makeRegistry(
        scene.tmp,
        {
          "acme.tool": {
            publisherId: "acme",
            versions: [
              { ...v, version: "1.0.0" },
              { ...v, version: "1.1.0" },
            ],
          },
        },
        3,
        { livenessKey: LKEY },
      );
      const doc = await signLivenessFile(
        {
          format: 1,
          livenessKey: LKEY,
          sequence: 2,
          generatedAt: "2026-10-18T12:00:00Z",
          nimbusVersion: "10.15.0",
          extensions: {
            "acme.tool@1.0.0": {
              checkedAt: "2026-10-10T00:00:00Z",
              hosts: { declared: 1, answered: 0 },
            },
            "acme.tool@1.1.0": {
              checkedAt: "2026-10-17T00:00:00Z",
              hosts: { declared: 2, answered: 2 },
            },
          },
        },
        LSEED,
      );
      writeFileSync(join(scene.tmp, LIVENESS_FILE), JSON.stringify(doc));
      const checked = await checkedOf();
      expect(checked.state).toBe("checked");
      expect(checked.text).toStartWith(
        "2 of 2 declared hosts answered (checked 2026-10-17, 1 day ago",
      );
      expect(checked.text).toContain("with Nimbus 10.15.0, by main");
      expect(livenessRows()).toBe(0); // a folder registry is read from disk, not ledgered
    });

    test("a starter pack reads not checked and its liveness file is never read", async () => {
      runIndexedSchemaMigrations(scene.db, 80);
      pin("main", scene.tmp);
      makeRegistry(
        scene.tmp,
        {
          "acme.tool": {
            publisherId: "acme",
            versions: [{ ...v, version: "1.0.0", kind: "starter-pack" }],
          },
        },
        3,
        { livenessKey: LKEY },
      );
      const doc = await signLivenessFile(
        {
          format: 1,
          livenessKey: LKEY,
          sequence: 2,
          generatedAt: "2026-10-18T12:00:00Z",
          nimbusVersion: "10.15.0",
          extensions: {
            "acme.tool@1.0.0": {
              checkedAt: "2026-10-17T00:00:00Z",
              hosts: { declared: 2, answered: 2 },
            },
          },
        },
        LSEED,
      );
      writeFileSync(join(scene.tmp, LIVENESS_FILE), JSON.stringify(doc));
      expect((await checkedOf()).text).toBe("not checked (a starter pack runs nothing)");
      // A folder registry is not ledgered, so the floor row is the proof the file was never read.
      expect(
        (scene.db.query("SELECT COUNT(*) AS n FROM registry_liveness_state").get() as { n: number })
          .n,
      ).toBe(0);
    });

    test("liveness: false (a score-only caller) never reads the file and still returns the score", async () => {
      runIndexedSchemaMigrations(scene.db, 80);
      pin("main", scene.tmp);
      makeRegistry(
        scene.tmp,
        { "acme.tool": { publisherId: "acme", versions: [{ ...v, version: "1.0.0" }] } },
        3,
        { livenessKey: LKEY },
      );
      const doc = await signLivenessFile(
        {
          format: 1,
          livenessKey: LKEY,
          sequence: 2,
          generatedAt: "2026-10-18T12:00:00Z",
          nimbusVersion: "10.15.0",
          extensions: {
            "acme.tool@1.0.0": {
              checkedAt: "2026-10-17T00:00:00Z",
              hosts: { declared: 2, answered: 2 },
            },
          },
        },
        LSEED,
      );
      writeFileSync(join(scene.tmp, LIVENESS_FILE), JSON.stringify(doc));
      const floorRows = () =>
        (scene.db.query("SELECT COUNT(*) AS n FROM registry_liveness_state").get() as { n: number })
          .n;
      const r = (await call("registry.info", {
        id: "acme.tool",
        registry: "main",
        liveness: false,
      })) as { value: { versions: unknown[]; evidence: { checked: { text: string } } } };
      expect(r.value.versions).toHaveLength(1);
      expect(r.value.evidence.checked.text).toBe("no checks available");
      // A folder registry is not ledgered, so the floor row is the proof the file was never read.
      expect(floorRows()).toBe(0);
      // Control: the same call without the flag reads the file and records its floor.
      expect((await checkedOf()).text).toStartWith("2 of 2 declared hosts answered");
      expect(floorRows()).toBe(1);
    });

    test("an index naming no key reads no checks published, and the file beside it is not read", async () => {
      runIndexedSchemaMigrations(scene.db, 80);
      pin("main", scene.tmp);
      makeRegistry(scene.tmp, {
        "acme.tool": { publisherId: "acme", versions: [{ ...v, version: "1.0.0" }] },
      });
      writeFileSync(join(scene.tmp, LIVENESS_FILE), "not read");
      expect((await checkedOf()).text).toBe("no checks published");
      expect(livenessRows()).toBe(0);
    });
  });

  test("the evidence names the version and channel it describes: a newer beta, not the stable", async () => {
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
    makeRegistry(
      scene.tmp,
      {
        "acme.tool": {
          publisherId: "acme",
          versions: [
            { version: "1.0.0", channel: "stable", name: "Tool" },
            { version: "2.0.0-beta.1", channel: "beta", name: "Tool", quality },
          ],
        },
      },
      7,
    );
    pin("main", scene.tmp);
    const r = (await call("registry.info", { id: "acme.tool", registry: "main" })) as {
      value: { evidence: { tested: { text: string } }; evidenceFor: unknown };
    };
    expect(r.value.evidenceFor).toEqual({ version: "2.0.0-beta.1", channel: "beta" });
    expect(r.value.evidence.tested.text).toContain("2 of 3 cases passed");
  });

  test("a qualityInvalid reason quoting index-chosen key names is capped at 200 characters", async () => {
    const keys = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`k${String(i)}${"x".repeat(60)}`, 1]),
    );
    makeRegistry(scene.tmp, {
      "acme.tool": {
        publisherId: "acme",
        versions: [{ version: "1.0.0", channel: "stable", name: "Tool", quality: keys }],
      },
    });
    pin("main", scene.tmp);
    const out = (await call("registry.info", { id: "acme.tool", registry: "main" })) as {
      value: { versions: Array<Record<string, unknown>> };
    };
    const reason = out.value.versions[0]?.["qualityInvalid"];
    expect(out.value.versions[0]?.["quality"]).toBeNull();
    expect(typeof reason).toBe("string");
    expect(String(reason)).toHaveLength(200);
    expect(String(reason)).toStartWith("quality has unexpected keys: k0");
  });
});
