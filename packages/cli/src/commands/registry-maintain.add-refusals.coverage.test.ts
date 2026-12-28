import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { Header, create as tarCreate } from "tar";
import {
  indexText,
  setupRegistryMaintainCoverageTests,
} from "./testing/registry-maintain.coverage.test-helpers.ts";

const fixture = setupRegistryMaintainCoverageTests();
const { makeExtension, init, run } = fixture;

describe("registry maintain add — package and manifest refusals", () => {
  async function refuses(source: string, expected: string): Promise<void> {
    const { dir, key } = await init(`reg-${String(fixture.extCounter)}`);
    const before = indexText(dir);
    expect(await run(["add", dir, source, "--key", key], 2)).toContain(expected);
    expect(indexText(dir)).toBe(before);
  }

  test("an empty package file is out of range", async () => {
    const empty = join(fixture.tmp, "empty.tgz");
    writeFileSync(empty, "");
    await refuses(empty, "package size is out of range");
  });

  test("a package with no manifest at its root", async () => {
    const dir = join(fixture.tmp, "bare");
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist", "index.js"), "1");
    await refuses(dir, "package has no nimbus.extension.json at its root");
  });

  test("a manifest that is not JSON", async () => {
    await refuses(await makeExtension({ rawManifest: "{nope" }), "manifest is not valid JSON");
  });

  test("a manifest that is a JSON array", async () => {
    await refuses(await makeExtension({ rawManifest: "[1]" }), "manifest is not a JSON object");
  });

  test("a manifest that is JSON null", async () => {
    await refuses(await makeExtension({ rawManifest: "null" }), "manifest is not a JSON object");
  });

  test("a manifest over 64 KiB", async () => {
    await refuses(
      await makeExtension({ rawManifest: JSON.stringify({ pad: "x".repeat(70 * 1024) }) }),
      "manifest is too large",
    );
  });

  test("a declared entry that is missing", async () => {
    await refuses(await makeExtension({ noEntry: true }), "extension entry dist/index.js");
  });

  test("an omitted entry falls back to dist/index.js (missing here)", async () => {
    await refuses(
      await makeExtension({ noEntry: true, edit: (m) => delete m["entry"] }),
      "extension entry dist/index.js is missing",
    );
  });

  test("an entry that escapes the package", async () => {
    await refuses(
      await makeExtension({ edit: (m) => (m["entry"] = "../outside.js") }),
      "extension entry ../outside.js is missing or outside the package",
    );
  });

  test("a manifest with no id", async () => {
    await refuses(
      await makeExtension({ edit: (m) => delete m["id"] }),
      "ERR_REGISTRY_MANIFEST_INVALID",
    );
  });

  for (const id of ["a/../b", "a//b", "a\\b", " ", "x".repeat(129)]) {
    test(`an unsafe id ${JSON.stringify(id.slice(0, 12))}`, async () => {
      await refuses(
        await makeExtension({ edit: (m) => (m["id"] = id) }),
        "ERR_REGISTRY_MANIFEST_INVALID",
      );
    });
  }

  for (const version of ["v1.0.0", "1.0", 7]) {
    test(`a non-semver version ${JSON.stringify(version)}`, async () => {
      await refuses(
        await makeExtension({ edit: (m) => (m["version"] = version) }),
        "ERR_REGISTRY_MANIFEST_INVALID",
      );
    });
  }

  test("a manifest without a signature is unsigned", async () => {
    await refuses(
      await makeExtension({ postSign: (m) => delete m["signature"] }),
      "ERR_REGISTRY_MANIFEST_INVALID",
    );
  });

  test("a manifest whose publisher has no key is unsigned", async () => {
    await refuses(
      await makeExtension({ postSign: (m) => (m["publisher"] = { id: "example" }) }),
      "ERR_REGISTRY_MANIFEST_INVALID",
    );
  });

  test("a manifest with a null publisher is unsigned", async () => {
    await refuses(
      await makeExtension({ postSign: (m) => (m["publisher"] = null) }),
      "ERR_REGISTRY_MANIFEST_INVALID",
    );
  });

  test("a malformed publisher id", async () => {
    await refuses(
      await makeExtension({
        edit: (m) => (m["publisher"] = { ...(m["publisher"] as object), id: "Bad Id" }),
      }),
      "ERR_REGISTRY_MANIFEST_INVALID",
    );
  });

  test("a publisher id over 64 chars", async () => {
    await refuses(
      await makeExtension({
        edit: (m) => (m["publisher"] = { ...(m["publisher"] as object), id: "a".repeat(65) }),
      }),
      "ERR_REGISTRY_MANIFEST_INVALID",
    );
  });

  test("a malformed publisher key", async () => {
    await refuses(
      await makeExtension({
        postSign: (m) => (m["publisher"] = { id: "example", key: "not-a-key" }),
      }),
      "ERR_REGISTRY_MANIFEST_INVALID",
    );
  });

  test("a signature that does not verify", async () => {
    await refuses(
      await makeExtension({ postSign: (m) => (m["version"] = "9.9.9") }),
      "ERR_REGISTRY_SIGNATURE_INVALID",
    );
  });

  test("an archive with a hardlink entry", async () => {
    const link = Buffer.alloc(512);
    new Header({ path: "hard", type: "Link", linkpath: "other", mode: 0o644 }).encode(link, 0);
    const tgz = join(fixture.tmp, "hard.tgz");
    writeFileSync(tgz, gzipSync(Buffer.concat([link, Buffer.alloc(1024)])));
    await refuses(tgz, "package entry hard is a hardlink");
  });

  test("an archive with a character-device entry", async () => {
    const dev = Buffer.alloc(512);
    new Header({ path: "tty", type: "CharacterDevice", mode: 0o644 }).encode(dev, 0);
    const tgz = join(fixture.tmp, "dev.tgz");
    writeFileSync(tgz, gzipSync(Buffer.concat([dev, Buffer.alloc(1024)])));
    await refuses(tgz, "package entry tty is a CharacterDevice entry");
  });
});

describe("registry maintain add — parity with the shared publish validator", () => {
  test("a tampered index is refused before the validator runs", async () => {
    const { dir, key } = await init();
    const index = JSON.parse(indexText(dir)) as Record<string, unknown>;
    index["sequence"] = 99;
    writeFileSync(join(dir, "index.json"), JSON.stringify(index));
    const before = indexText(dir);
    // A package the validator would refuse (unsigned) reports the index failure instead.
    const unsigned = await makeExtension({ postSign: (m) => delete m["signature"] });
    const msg = await run(["add", dir, unsigned, "--key", key], 2);
    expect(msg).toContain("does not verify");
    expect(msg).not.toContain("ERR_REGISTRY_");
    expect(indexText(dir)).toBe(before);
  });

  test("a registry that requires publisher namespaces refuses an id outside it", async () => {
    const { dir, key } = await init();
    writeFileSync(
      join(dir, "nimbus-registry.json"),
      JSON.stringify({ format: 1, requirePublisherNamespace: true }),
    );
    const msg = await run(["add", dir, await makeExtension(), "--key", key], 2);
    expect(msg).toContain("ERR_REGISTRY_NAMESPACE_REQUIRED");
  });

  test("a registry that requires namespaces accepts an id inside it", async () => {
    const { dir, key } = await init();
    writeFileSync(
      join(dir, "nimbus-registry.json"),
      JSON.stringify({ format: 1, requirePublisherNamespace: true }),
    );
    await run(
      ["add", dir, await makeExtension({ edit: (m) => (m["id"] = "example/tool") }), "--key", key],
      0,
    );
  });

  test("a malformed nimbus-registry.json is refused with its own code", async () => {
    const { dir, key } = await init();
    writeFileSync(join(dir, "nimbus-registry.json"), JSON.stringify({ format: 1 }));
    const msg = await run(["add", dir, await makeExtension(), "--key", key], 2);
    expect(msg).toContain("ERR_REGISTRY_CONFIG_INVALID");
  });

  test("a package holding a file outside the package set is refused", async () => {
    const { dir, key } = await init();
    const ext = await makeExtension();
    writeFileSync(join(ext, "secrets.env"), "X=1\n");
    const tgz = join(fixture.tmp, "extra.tgz");
    await tarCreate({ gzip: true, file: tgz, cwd: ext }, [
      "nimbus.extension.json",
      "dist",
      "secrets.env",
    ]);
    const msg = await run(["add", dir, tgz, "--key", key], 2);
    expect(msg).toContain("ERR_REGISTRY_PACKAGE_FILE_SET");
  });
});
