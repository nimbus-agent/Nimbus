import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signTrustStatement } from "@nimbus-dev/registry-format";
import nacl from "tweetnacl";
import {
  recordTrustStatements,
  replaceCurrentVerifications,
} from "../extensions/trust/trust-store.ts";
import { encodeBase64 } from "../util/base64.ts";
import {
  type FixtureVersion,
  makeRegistry,
  ROOT_KEY,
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

  test("search matches name case-insensitively across two registries and tags results", async () => {
    makeRegistry(scene.tmp, {
      "acme.tool": {
        publisherId: "acme",
        versions: [
          { version: "1.0.0", channel: "stable", name: "Old Name" },
          { version: "1.1.0", channel: "stable", name: "Widget Tool" },
          { version: "1.2.0-beta.1", channel: "beta", name: "Widget Tool" },
        ],
      },
    });
    makeRegistry(other, {
      "other.widget": {
        publisherId: "other",
        versions: [{ version: "2.0.0", channel: "stable", name: "Another" }],
      },
      "x.unrelated": {
        publisherId: "x",
        versions: [{ version: "1.0.0", channel: "stable", name: "Nope" }],
      },
    });
    pin("main", scene.tmp);
    pin("second", other);
    const out = (await call("registry.search", { query: "WIDGET" })) as {
      value: { results: unknown[]; errors: unknown[] };
    };
    expect(out.value.errors).toEqual([]);
    expect(out.value.results).toEqual([
      {
        registry: "main",
        id: "acme.tool",
        name: "Widget Tool",
        publisherId: "acme",
        latestStable: "1.1.0",
        latestBeta: "1.2.0-beta.1",
        blocked: false,
        verifiedPublisher: null,
        quality: null,
      },
      {
        registry: "second",
        id: "other.widget",
        name: "Another",
        publisherId: "other",
        latestStable: "2.0.0",
        latestBeta: null,
        blocked: false,
        verifiedPublisher: null,
        quality: null,
      },
    ]);
  });

  test("search and info report the verified publisher when the current Nimbus verification lists the key (R6)", async () => {
    makeRegistry(scene.tmp, {
      "acme.tool": {
        publisherId: "acme",
        versions: [{ version: "1.0.0", channel: "stable", name: "Tool" }],
      },
    });
    pin("main", scene.tmp);
    const seed = Uint8Array.from({ length: 32 }, (_, i) => i + 90);
    const nimbusKey = encodeBase64(nacl.sign.keyPair.fromSeed(seed).publicKey);
    const vouch = await signTrustStatement(
      {
        kind: "publisher.verified",
        issuedAt: "2026-10-27T12:00:00Z",
        signerKey: nimbusKey,
        publisherId: "acme",
        keys: [ROOT_KEY],
        github: "acme-dev",
        verifiedAt: "2026-10-20T00:00:00Z",
      },
      seed,
    );
    replaceCurrentVerifications(scene.db, [vouch], nimbusKey, 1);
    const badge = { github: "acme-dev", verifiedAt: "2026-10-20T00:00:00Z" };
    const search = (await call("registry.search", { query: "tool" })) as {
      value: { results: Array<{ verifiedPublisher: unknown }> };
    };
    expect(search.value.results[0]?.verifiedPublisher).toEqual(badge);
    const info = (await call("registry.info", { id: "acme.tool" })) as {
      value: { verifiedPublisher: unknown };
    };
    expect(info.value.verifiedPublisher).toEqual(badge);
    replaceCurrentVerifications(scene.db, [], nimbusKey, 2);
    const after = (await call("registry.search", { query: "tool" })) as {
      value: { results: Array<{ verifiedPublisher: unknown }> };
    };
    expect(after.value.results[0]?.verifiedPublisher).toBeNull();
  });

  test("info returns the registry's report URL, or none (trust layer PR 4a)", async () => {
    const ext = {
      "acme.tool": {
        publisherId: "acme",
        versions: [{ version: "1.0.0", channel: "stable" as const, name: "Tool" }],
      },
    };
    makeRegistry(scene.tmp, ext, 3, { reportUrl: "https://github.com/acme/registry/issues/new" });
    pin("main", scene.tmp);
    const info = (await call("registry.info", { id: "acme.tool", registry: "main" })) as {
      value: { reportUrl: unknown };
    };
    expect(info.value.reportUrl).toBe("https://github.com/acme/registry/issues/new");
    makeRegistry(scene.tmp, ext, 4, { reportUrl: "javascript:alert(1)" });
    const bad = (await call("registry.info", { id: "acme.tool", registry: "main" })) as {
      value: { reportUrl: unknown };
    };
    expect(bad.value.reportUrl).toBeNull();
  });

  test("info shows the newest version's provenance only when its manifest names the same repository (PR 4c)", async () => {
    const provenance = {
      sourceRepository: "acme/tool",
      commit: "c".repeat(40),
      workflow: ".github/workflows/release.yml@refs/tags/v1.0.0",
      runner: "github-hosted" as const,
      verifiedAt: "2026-10-01T00:00:00Z",
    };
    const info = async (versions: FixtureVersion[], sequence: number) => {
      makeRegistry(scene.tmp, { "acme.tool": { publisherId: "acme", versions } }, sequence);
      const r = (await call("registry.info", { id: "acme.tool", registry: "main" })) as {
        value: { provenance: unknown };
      };
      return r.value.provenance;
    };
    pin("main", scene.tmp);
    const v = { version: "1.0.0", channel: "stable" as const, name: "Tool" };
    expect(await info([{ ...v, repository: "acme/tool", provenance }], 3)).toEqual(provenance);
    // The registry recorded it, but the publisher-signed manifest names another repository, or none.
    expect(await info([{ ...v, repository: "evil/tool", provenance }], 4)).toBeNull();
    expect(await info([{ ...v, provenance }], 5)).toBeNull();
    // Malformed provenance in the signed index is no provenance, never a refusal.
    expect(
      await info([{ ...v, repository: "acme/tool", provenance: { commit: "x" } }], 6),
    ).toBeNull();
    // Only the newest version: an older version's provenance is not shown.
    expect(
      await info(
        [
          { ...v, repository: "acme/tool", provenance },
          { version: "1.1.0", channel: "stable", name: "Tool", repository: "acme/tool" },
        ],
        7,
      ),
    ).toBeNull();
  });

  test("search carries the offered version's quality, never a newer beta's or a malformed one", async () => {
    const quality = (score: number, passed: number) => ({
      scorer: 1,
      score,
      cases: 2,
      passed,
      rubrics: {
        exact: { cases: 2, passed },
        "json-match": { cases: 0, passed: 0 },
        "one-of": { cases: 0, passed: 0 },
      },
    });
    const search = async (versions: FixtureVersion[], sequence: number) => {
      makeRegistry(scene.tmp, { "acme.tool": { publisherId: "acme", versions } }, sequence);
      const r = (await call("registry.search", { query: "tool" })) as {
        value: { results: Array<Record<string, unknown>> };
      };
      return r.value.results[0];
    };
    pin("main", scene.tmp);
    const offered = await search(
      [
        { version: "1.0.0", channel: "stable", name: "Tool", quality: quality(50, 1) },
        { version: "2.0.0-beta.1", channel: "beta", name: "Tool", quality: quality(100, 2) },
      ],
      3,
    );
    expect(offered?.["quality"]).toEqual({ score: 50, cases: 2, passed: 1 });
    // Beta only: the beta is offered, so its quality is shown.
    const betaOnly = await search(
      [{ version: "2.0.0-beta.1", channel: "beta", name: "Tool", quality: quality(100, 2) }],
      4,
    );
    expect(betaOnly?.["quality"]).toEqual({ score: 100, cases: 2, passed: 2 });
    const malformed = await search(
      [{ version: "1.0.0", channel: "stable", name: "Tool", quality: "87" }],
      5,
    );
    expect(malformed?.["quality"]).toBeNull();
  });

  test("search marks an extension whose newest offered version is taken down (I48)", async () => {
    makeRegistry(scene.tmp, {
      "acme.tool": {
        publisherId: "acme",
        versions: [
          { version: "1.0.0", channel: "stable", name: "Tool" },
          { version: "1.1.0", channel: "stable", name: "Tool" },
        ],
      },
    });
    pin("main", scene.tmp);
    const seed = Uint8Array.from({ length: 32 }, (_, i) => i + 60);
    const nimbusKey = encodeBase64(nacl.sign.keyPair.fromSeed(seed).publicKey);
    const takedown = (versions: string[]) =>
      signTrustStatement(
        {
          kind: "extension.takedown",
          issuedAt: "2026-10-26T12:00:00Z",
          signerKey: nimbusKey,
          extensionId: "acme.tool",
          publisherId: "acme",
          versions,
          reason: "malware",
        },
        seed,
      );
    const search = async () =>
      (
        (await call("registry.search", { query: "tool" })) as {
          value: { results: Array<{ blocked: boolean }> };
        }
      ).value.results[0]?.blocked;
    recordTrustStatements(
      scene.db,
      [await takedown(["1.0.0"])],
      { kind: "feed", nimbusRootKey: nimbusKey },
      1,
    );
    expect(await search()).toBe(false);
    const infoBlocked = async () =>
      (
        (await call("registry.info", { id: "acme.tool", liveness: false })) as {
          value: { versions: Array<{ version: string; blocked: boolean }> };
        }
      ).value.versions.map((v) => [v.version, v.blocked]);
    // `info` carries the same verdict per version, so the desktop tile can show it.
    expect(await infoBlocked()).toEqual([
      ["1.1.0", false],
      ["1.0.0", true],
    ]);
    recordTrustStatements(
      scene.db,
      [await takedown(["1.1.0"])],
      { kind: "feed", nimbusRootKey: nimbusKey },
      1,
    );
    expect(await search()).toBe(true);
    expect(await infoBlocked()).toEqual([
      ["1.1.0", true],
      ["1.0.0", true],
    ]);
  });

  test("search reports an unreachable registry and still returns others", async () => {
    makeRegistry(scene.tmp, {
      "acme.tool": {
        publisherId: "acme",
        versions: [{ version: "1.0.0", channel: "stable", name: "Tool" }],
      },
    });
    pin("main", scene.tmp);
    pin("gone", join(other, "missing"));
    const out = (await call("registry.search", { query: "tool" })) as {
      value: {
        results: Array<{ registry: string }>;
        errors: Array<{ registry: string; error: string }>;
      };
    };
    expect(out.value.results.map((r) => r.registry)).toEqual(["main"]);
    expect(out.value.errors).toHaveLength(1);
    expect(out.value.errors[0]?.registry).toBe("gone");
    expect(out.value.errors[0]?.error).toContain("ERR_REGISTRY_");
  });

  test("info without --registry is ambiguous when two registries carry the id", async () => {
    const ext = {
      "acme.tool": {
        publisherId: "acme",
        versions: [{ version: "1.0.0", channel: "stable" as const, name: "Tool" }],
      },
    };
    makeRegistry(scene.tmp, ext);
    makeRegistry(other, ext);
    pin("main", scene.tmp);
    pin("second", other);
    await expect(call("registry.info", { id: "acme.tool" })).rejects.toThrow(
      /ERR_REGISTRY_AMBIGUOUS.*main.*second/,
    );
    const ok = (await call("registry.info", { id: "acme.tool", registry: "second" })) as {
      value: { registry: string };
    };
    expect(ok.value.registry).toBe("second");
  });

  test("info for an id no registry carries is ERR_REGISTRY_NOT_FOUND", async () => {
    makeRegistry(scene.tmp, {});
    pin("main", scene.tmp);
    await expect(call("registry.info", { id: "nope.tool" })).rejects.toThrow(
      "ERR_REGISTRY_NOT_FOUND",
    );
  });
});
