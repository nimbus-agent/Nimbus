import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { MAX_MANIFEST_BYTES } from "./caps.ts";
import { RegistryError } from "./errors.ts";
import {
  ENTRY_SOURCE,
  enc,
  entryFor,
  expectRefused,
  indexOf,
  KEY,
  NO_NS,
  NS,
  request,
  setupValidatePublishTests,
  sha256,
  signedManifest,
} from "./testing/validate-publish.test-helpers.ts";
import {
  effectiveRegistryConfig,
  parseRegistryConfig,
  validatePublish,
} from "./validate-publish.ts";

const scene = setupValidatePublishTests();
const { candidate } = scene;

describe("parseRegistryConfig", () => {
  test("parses the config", () => {
    expect(parseRegistryConfig(enc('{"format":1,"requirePublisherNamespace":true}'))).toEqual(NS);
  });

  test("an unknown key is refused", () => {
    expect(() =>
      parseRegistryConfig(enc('{"format":1,"requirePublisherNamespace":true,"x":1}')),
    ).toThrow("unknown key: x");
  });

  test("a missing key, a wrong format and a non-boolean rule are refused", () => {
    expect(() => parseRegistryConfig(enc('{"format":1}'))).toThrow("requirePublisherNamespace");
    expect(() => parseRegistryConfig(enc('{"format":2,"requirePublisherNamespace":true}'))).toThrow(
      "format",
    );
    expect(() =>
      parseRegistryConfig(enc('{"format":1,"requirePublisherNamespace":"yes"}')),
    ).toThrow("requirePublisherNamespace");
    expect(() => parseRegistryConfig(enc("[1]"))).toThrow("object");
    expect(() => parseRegistryConfig(enc("{nope"))).toThrow("JSON");
  });

  test("every malformed config is refused with ERR_REGISTRY_CONFIG_INVALID", () => {
    for (const text of [
      "{nope",
      "[1]",
      '{"format":1}',
      '{"format":2,"requirePublisherNamespace":true}',
      '{"format":1,"requirePublisherNamespace":true,"x":1}',
      `{"format":1,"requirePublisherNamespace":true,"pad":"${"p".repeat(5000)}"}`,
    ]) {
      let code: string | undefined;
      try {
        parseRegistryConfig(enc(text));
      } catch (e) {
        code = e instanceof RegistryError ? e.code : "not a RegistryError";
      }
      expect(code).toBe("ERR_REGISTRY_CONFIG_INVALID");
    }
  });
});

describe("effectiveRegistryConfig", () => {
  test("is the stricter of gh-pages' and the default branch's, absent counting as no rule", () => {
    expect(effectiveRegistryConfig(undefined, undefined)).toEqual(NO_NS);
    expect(effectiveRegistryConfig(NO_NS, NO_NS)).toEqual(NO_NS);
    expect(effectiveRegistryConfig(NS, undefined)).toEqual(NS);
    expect(effectiveRegistryConfig(undefined, NS)).toEqual(NS);
    expect(effectiveRegistryConfig(NO_NS, NS)).toEqual(NS);
    expect(effectiveRegistryConfig(NS, NO_NS)).toEqual(NS);
  });
});

describe("validatePublish", () => {
  test("a good candidate yields a fully populated verdict", async () => {
    const c = await candidate();
    const v = await validatePublish(c, await indexOf(), NS, scene.work);
    expect(v).toEqual({
      id: "acme/echo",
      version: "1.0.0",
      channel: "stable",
      name: "Echo",
      publisher: { id: "acme", key: KEY },
      entryHash: sha256(enc(ENTRY_SOURCE)),
      manifestSha256: sha256(c.manifestBytes),
      packageSha256: sha256(c.packageBytes),
      packageSizeBytes: c.packageBytes.byteLength,
      newId: true,
      hasEvals: false,
      starterPack: false,
      permissions: { network: ["api.example.com"], filesystem: { read: [], write: [] } },
    });
    // Its scratch space is inside `work` and is cleaned up.
    expect(readdirSync(scene.work)).toEqual([]);
  });

  test("a malformed funding or license is refused; valid ones pass", async () => {
    const run = async (extra: Record<string, unknown>) =>
      validatePublish(
        await candidate({ manifest: await signedManifest({ extra }) }),
        await indexOf(),
        NS,
        scene.work,
      );
    await expect(run({ funding: [{ url: "http://x.com" }] })).rejects.toThrow(
      /ERR_REGISTRY_MANIFEST_INVALID: funding:/,
    );
    await expect(run({ license: "MIT OR" })).rejects.toThrow(/license:/);
    const v = await run({
      funding: [{ url: "https://github.com/sponsors/acme", label: "Sponsor" }],
      license: "MIT",
    });
    expect(v.repository).toBeUndefined();
  });

  test("a declared repository rides the verdict; a malformed one is absent, never a refusal", async () => {
    const declared = await signedManifest({ extra: { repository: "acme/echo" } });
    const v = await validatePublish(
      await candidate({ manifest: declared }),
      await indexOf(),
      NS,
      scene.work,
    );
    expect(v.repository).toBe("acme/echo");
    const malformed = await signedManifest({
      extra: { repository: "https://github.com/acme/echo.git" },
    });
    const w = await validatePublish(
      await candidate({ manifest: malformed }),
      await indexOf(),
      NS,
      scene.work,
    );
    expect(w.repository).toBeUndefined();
    expect("repository" in w).toBe(false);
  });

  test("a new version of an indexed id by the same publisher is not a new id", async () => {
    const signed = await indexOf({ "acme/echo": entryFor("acme/echo", "acme", KEY, ["0.9.0"]) });
    const v = await validatePublish(
      await candidate({ req: request({ channel: "beta" }) }),
      signed,
      NS,
      scene.work,
    );
    expect(v.newId).toBe(false);
    expect(v.channel).toBe("beta");
  });

  // Rule 1
  test("a publish request with an unknown key is refused", async () => {
    await expectRefused(
      validatePublish(
        await candidate({ req: request({ extra: 1 }) }),
        await indexOf(),
        NS,
        scene.work,
      ),
      "ERR_REGISTRY_PUBLISH_REQUEST_INVALID",
      "unknown key: extra",
    );
  });

  test("a publish request with an unknown channel is refused", async () => {
    await expectRefused(
      validatePublish(
        await candidate({ req: request({ channel: "nightly" }) }),
        await indexOf(),
        NS,
        scene.work,
      ),
      "ERR_REGISTRY_PUBLISH_REQUEST_INVALID",
      "channel",
    );
  });

  test("a publish request that is not JSON or misses a key is refused", async () => {
    await expectRefused(
      validatePublish(await candidate({ req: enc("{nope") }), await indexOf(), NS, scene.work),
      "ERR_REGISTRY_PUBLISH_REQUEST_INVALID",
      "JSON",
    );
    await expectRefused(
      validatePublish(
        await candidate({ req: enc('{"id":"acme/echo","version":"1.0.0","channel":"stable"}') }),
        await indexOf(),
        NS,
        scene.work,
      ),
      "ERR_REGISTRY_PUBLISH_REQUEST_INVALID",
      "publisherFingerprint",
    );
  });

  test("a publish request whose id or version is not a string is refused", async () => {
    await expectRefused(
      validatePublish(
        await candidate({ req: request({ id: 5 }) }),
        await indexOf(),
        NS,
        scene.work,
      ),
      "ERR_REGISTRY_PUBLISH_REQUEST_INVALID",
      "must be strings",
    );
    await expectRefused(
      validatePublish(
        await candidate({ req: request({ version: 1 }) }),
        await indexOf(),
        NS,
        scene.work,
      ),
      "ERR_REGISTRY_PUBLISH_REQUEST_INVALID",
      "must be strings",
    );
  });

  test("a publish request fingerprint that is not 32 lowercase hex characters is refused", async () => {
    for (const bad of [42, "ABCDEF", "a".repeat(31)]) {
      await expectRefused(
        validatePublish(
          await candidate({ req: request({ publisherFingerprint: bad }) }),
          await indexOf(),
          NS,
          scene.work,
        ),
        "ERR_REGISTRY_PUBLISH_REQUEST_INVALID",
        "32 lowercase hex characters",
      );
    }
  });

  // Rule 2
  test("an oversized manifest is refused before it is parsed", async () => {
    const manifest = enc(" ".repeat(MAX_MANIFEST_BYTES + 1));
    await expectRefused(
      validatePublish(
        await candidate({ manifest, pkg: new Uint8Array(1) }),
        await indexOf(),
        NS,
        scene.work,
      ),
      "ERR_REGISTRY_TOO_LARGE",
      "manifest",
    );
  });

  test("a manifest the manifest rules refuse is refused", async () => {
    const manifest = enc(JSON.stringify({ id: "acme/echo", version: "1.0.0", updateChannel: "x" }));
    await expectRefused(
      validatePublish(
        await candidate({ manifest, pkg: new Uint8Array(1) }),
        await indexOf(),
        NS,
        scene.work,
      ),
      "ERR_REGISTRY_MANIFEST_INVALID",
      "updateChannel",
    );
  });

  test("a non-semver manifest version is refused", async () => {
    const manifest = await signedManifest({ version: "1.0" });
    await expectRefused(
      validatePublish(
        await candidate({ manifest, dirVersion: "1.0", req: request({ version: "1.0" }) }),
        await indexOf(),
        NS,
        scene.work,
      ),
      "ERR_REGISTRY_MANIFEST_INVALID",
      "semver",
    );
  });

  // Rule 3
  test("a manifest id that differs from the directory is refused", async () => {
    await expectRefused(
      validatePublish(await candidate({ dirId: "acme/other" }), await indexOf(), NS, scene.work),
      "ERR_REGISTRY_PUBLISH_REQUEST_INVALID",
      "acme/other",
    );
  });
});
