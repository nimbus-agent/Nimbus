import { describe, expect, test } from "bun:test";
import { MAX_PACKAGE_BYTES } from "./caps.ts";
import {
  ENTRY_SOURCE,
  enc,
  entryFor,
  expectRefused,
  indexOf,
  KEY,
  NO_NS,
  NS,
  refusal,
  request,
  setupValidatePublishTests,
  sha256,
  signedManifest,
  ustar,
} from "./testing/validate-publish.test-helpers.ts";
import { validatePublish } from "./validate-publish.ts";

const scene = setupValidatePublishTests();
const { packOf, rawTgz, candidate } = scene;

describe("validatePublish", () => {
  // Rule 10
  test("an already indexed version is refused", async () => {
    const signed = await indexOf({ "acme/echo": entryFor("acme/echo", "acme", KEY, ["1.0.0"]) });
    await expectRefused(
      validatePublish(await candidate(), signed, NS, scene.work),
      "ERR_REGISTRY_VERSION_EXISTS",
      "acme/echo@1.0.0",
    );
  });

  // Rule 11
  test("an oversized package is refused before it is read", async () => {
    await expectRefused(
      validatePublish(
        await candidate({ pkg: new Uint8Array(MAX_PACKAGE_BYTES + 1) }),
        await indexOf(),
        NS,
        scene.work,
      ),
      "ERR_REGISTRY_TOO_LARGE",
      "package",
    );
  });

  test("a package that is not a tarball is refused", async () => {
    await expectRefused(
      validatePublish(
        await candidate({ pkg: enc("not a tarball at all") }),
        await indexOf(),
        NS,
        scene.work,
      ),
      "ERR_REGISTRY_EXTRACT_FAILED",
      "package",
    );
  });

  // Rule 12
  test("a package whose manifest differs from the committed manifest is refused", async () => {
    const manifest = await signedManifest();
    const pkg = await packOf(await signedManifest({ extra: { changelog: "other" } }));
    await expectRefused(
      validatePublish(await candidate({ manifest, pkg }), await indexOf(), NS, scene.work),
      "ERR_REGISTRY_MANIFEST_MISMATCH",
      "nimbus.extension.json",
    );
  });

  // Rule 13
  test("an entry outside dist/ is refused", async () => {
    const manifest = await signedManifest({ extra: { entry: "README.md" } });
    await expectRefused(
      validatePublish(await candidate({ manifest }), await indexOf(), NS, scene.work),
      "ERR_REGISTRY_PACKAGE_FILE_SET",
      "extension entry README.md must be a file inside dist/",
    );
  });

  const starterPackManifest = (): Promise<Uint8Array> =>
    signedManifest({
      omit: ["entry", "permissions"],
      extra: { kind: "starter-pack", dependsOn: { "acme/other": "^1.0.0" } },
    });

  test("starter pack publishes", async () => {
    const manifest = await starterPackManifest();
    const pkg = await rawTgz(manifest, ["README.md", "nimbus.extension.json"]);
    const v = await validatePublish(
      await candidate({ manifest, pkg }),
      await indexOf(),
      NS,
      scene.work,
    );
    expect(v.entryHash).toBe(sha256(manifest));
    expect(v.starterPack).toBe(true);
    expect(v.permissions).toEqual({ network: [], filesystem: { read: [], write: [] } });
  });

  test("starter pack with dist file refused", async () => {
    const manifest = await starterPackManifest();
    const pkg = await rawTgz(manifest, ["dist/index.js", "nimbus.extension.json"]);
    await expectRefused(
      validatePublish(await candidate({ manifest, pkg }), await indexOf(), NS, scene.work),
      "ERR_REGISTRY_PACKAGE_FILE_SET",
      "a starter pack holds no dist/ files",
    );
  });

  test("starter pack with an evals file refused", async () => {
    const manifest = await starterPackManifest();
    const pkg = await rawTgz(manifest, ["evals/a.eval.json", "nimbus.extension.json"]);
    await expectRefused(
      validatePublish(await candidate({ manifest, pkg }), await indexOf(), NS, scene.work),
      "ERR_REGISTRY_PACKAGE_FILE_SET",
      "starter pack holds no evals/ files",
    );
  });

  test("an extension package carrying evals/ passes rule 13", async () => {
    const manifest = await signedManifest();
    const pkg = await rawTgz(manifest, [
      "dist/index.js",
      "evals/a.eval.json",
      "nimbus.extension.json",
    ]);
    const v = await validatePublish(
      await candidate({ manifest, pkg }),
      await indexOf(),
      NS,
      scene.work,
    );
    expect(v.entryHash).toBeDefined();
    expect(v.hasEvals).toBe(true);
  });

  test("hasEvals means a suite file: fixtures alone under evals/ do not count", async () => {
    const manifest = await signedManifest();
    const verdict = async (files: Record<string, string>) =>
      validatePublish(
        await candidate({ manifest, pkg: await packOf(manifest, files) }),
        await indexOf(),
        NS,
        scene.work,
      );
    expect((await verdict({ "evals/fixture.txt": "x" })).hasEvals).toBe(false);
    expect((await verdict({ "evals/data/a.eval.json": "x" })).hasEvals).toBe(false);
    expect((await verdict({ "evals/fixture.txt": "x", "evals/a.eval.json": "{}" })).hasEvals).toBe(
      true,
    );
    expect((await verdict({})).hasEvals).toBe(false);
  });

  test("a package holding a file outside the package file set is refused", async () => {
    const manifest = await signedManifest();
    const pkg = await rawTgz(manifest, ["dist/index.js", "nimbus.extension.json", "src/server.ts"]);
    await expectRefused(
      validatePublish(await candidate({ manifest, pkg }), await indexOf(), NS, scene.work),
      "ERR_REGISTRY_PACKAGE_FILE_SET",
      "src/server.ts",
    );
  });

  test("an entry named only by `entrypoint` is accepted and that file is hashed", async () => {
    const manifest = await signedManifest({
      omit: ["entry"],
      extra: { entrypoint: "dist/server.js" },
    });
    const pkg = await packOf(manifest, { "dist/server.js": "server" });
    const v = await validatePublish(
      await candidate({ manifest, pkg }),
      await indexOf(),
      NS,
      scene.work,
    );
    expect(v.entryHash).toBe(sha256(enc("server")));
  });

  test("an `entrypoint` outside dist/ is refused", async () => {
    const manifest = await signedManifest({ omit: ["entry"], extra: { entrypoint: "README.md" } });
    await expectRefused(
      validatePublish(await candidate({ manifest }), await indexOf(), NS, scene.work),
      "ERR_REGISTRY_PACKAGE_FILE_SET",
      "extension entry README.md must be a file inside dist/",
    );
  });

  // Rule 2: only the canonical spelling of an id may be published.
  for (const [id, config] of [
    ["acme//echo", NS],
    ["acme/./echo", NS],
    [" acme/echo", NS],
    ["acme/echo/", NS],
    ["acme\\echo", NO_NS],
    ["./acme/echo", NO_NS],
    ["/acme/echo", NO_NS],
  ] as const) {
    test(`a non-canonical id ${JSON.stringify(id)} is refused`, async () => {
      const manifest = await signedManifest({ id });
      await expectRefused(
        validatePublish(
          await candidate({ manifest, dirId: id, req: request({ id }) }),
          await indexOf(),
          config,
          scene.work,
        ),
        "ERR_REGISTRY_MANIFEST_INVALID",
        "is not canonical",
      );
    });
  }

  for (const id of [
    "acme/ec:ho",
    "acme/ec*ho",
    "acme/_echo",
    "acme/.echo",
    "acme/ec#ho",
    "acme/ec?ho",
    "acme/ec%ho",
    "acme/echo.",
    "acme/echo.lock",
  ]) {
    test(`an id a registry cannot serve, ${JSON.stringify(id)}, is refused`, async () => {
      const manifest = await signedManifest({ id });
      await expectRefused(
        validatePublish(
          await candidate({ manifest, dirId: id, req: request({ id }) }),
          await indexOf(),
          NS,
          scene.work,
        ),
        "ERR_REGISTRY_MANIFEST_INVALID",
        "cannot be published: segment",
      );
    });
  }

  test("an id with '.', '_' and '-' inside a segment is accepted", async () => {
    const id = "acme/echo.v2_beta-1";
    const manifest = await signedManifest({ id });
    const v = await validatePublish(
      await candidate({ manifest, dirId: id, req: request({ id }) }),
      await indexOf(),
      NS,
      scene.work,
    );
    expect(v.id).toBe(id);
  });

  test("a non-canonical twin of an indexed id is refused, not published as a new id", async () => {
    const signed = await indexOf({ "acme/echo": entryFor("acme/echo", "acme", KEY, ["0.9.0"]) });
    const id = "acme//echo";
    const manifest = await signedManifest({ id });
    await expectRefused(
      validatePublish(
        await candidate({ manifest, dirId: id, req: request({ id }) }),
        signed,
        NS,
        scene.work,
      ),
      "ERR_REGISTRY_MANIFEST_INVALID",
      "is not canonical",
    );
  });

  test("a version with surrounding whitespace is refused", async () => {
    const manifest = await signedManifest({ version: " 1.0.0" });
    await expectRefused(
      validatePublish(await candidate({ manifest }), await indexOf(), NS, scene.work),
      "ERR_REGISTRY_MANIFEST_INVALID",
      "surrounding whitespace",
    );
  });

  test("a version with build metadata is refused", async () => {
    const manifest = await signedManifest({ version: "1.0.0+r2" });
    await expectRefused(
      validatePublish(
        await candidate({
          manifest,
          dirVersion: "1.0.0+r2",
          req: request({ version: "1.0.0+r2" }),
        }),
        await indexOf(),
        NS,
        scene.work,
      ),
      "ERR_REGISTRY_MANIFEST_INVALID",
      "build metadata",
    );
  });

  test("a version of equal precedence to an indexed one is refused", async () => {
    const signed = await indexOf({ "acme/echo": entryFor("acme/echo", "acme", KEY, ["1.0.0+r1"]) });
    await expectRefused(
      validatePublish(await candidate(), signed, NS, scene.work),
      "ERR_REGISTRY_VERSION_EXISTS",
      "as 1.0.0+r1",
    );
  });

  test("a package holding the same file twice is refused", async () => {
    const manifest = await signedManifest();
    const pkg = ustar([
      { name: "nimbus.extension.json", body: manifest },
      { name: "dist/index.js", body: ENTRY_SOURCE },
      { name: "dist/index.js", body: ENTRY_SOURCE },
    ]);
    await expectRefused(
      validatePublish(await candidate({ manifest, pkg }), await indexOf(), NS, scene.work),
      "ERR_REGISTRY_PACKAGE_FILE_SET",
      "package holds dist/index.js more than once",
    );
  });

  test("package files that differ only by case are refused", async () => {
    const manifest = await signedManifest();
    const pkg = ustar([
      { name: "nimbus.extension.json", body: manifest },
      { name: "dist/index.js", body: ENTRY_SOURCE },
      { name: "dist/lib.js", body: "a" },
      { name: "dist/LIB.js", body: "b" },
    ]);
    await expectRefused(
      validatePublish(await candidate({ manifest, pkg }), await indexOf(), NS, scene.work),
      "ERR_REGISTRY_PACKAGE_FILE_SET",
      "differ only by case",
    );
  });

  test("the checks run in order: the signature before registry state", async () => {
    // Unsigned AND a duplicate version: the signature refusal comes first.
    const signed = await indexOf({ "acme/echo": entryFor("acme/echo", "acme", KEY, ["1.0.0"]) });
    const manifest = await signedManifest({ unsigned: true });
    const e = await refusal(validatePublish(await candidate({ manifest }), signed, NS, scene.work));
    expect(e.code).toBe("ERR_REGISTRY_SIGNATURE_INVALID");
  });
});
