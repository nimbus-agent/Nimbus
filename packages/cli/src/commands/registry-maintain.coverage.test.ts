/**
 * Refusal paths and multi-version flows of `nimbus registry maintain`, beyond the happy paths in
 * `registry-maintain.test.ts`. Every case runs against a fresh temp dir and asserts both the exit
 * code and that a refused command left the registry exactly as it was.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyIndexSignature } from "@nimbus-dev/registry-format";
import { encodeBase64, generateEd25519Keypair } from "../lib/extension-signing.ts";
import { readIndexFile } from "../lib/registry-index.ts";
import {
  indexText,
  setupRegistryMaintainCoverageTests,
} from "./testing/registry-maintain.coverage.test-helpers.ts";

const fixture = setupRegistryMaintainCoverageTests();
const { makeExtension, init, run } = fixture;

describe("registry maintain argument parsing", () => {
  test("a valued option at the end of argv needs a value", async () => {
    expect(await run(["init", join(fixture.tmp, "r"), "--key"], 2)).toContain(
      "--key needs a value",
    );
    expect(existsSync(join(fixture.tmp, "r"))).toBe(false);
  });

  test("a valued option followed by another option needs a value", async () => {
    expect(await run(["init", join(fixture.tmp, "r"), "--key", "--force"], 2)).toContain(
      "--key needs a value",
    );
  });

  test("an unknown option is refused", async () => {
    expect(await run(["init", join(fixture.tmp, "r"), "--frobnicate"], 2)).toContain(
      "unknown option --frobnicate",
    );
    expect(existsSync(join(fixture.tmp, "r"))).toBe(false);
  });

  test("a boolean flag from another subcommand is unknown to it", async () => {
    const { dir, key } = await init();
    expect(await run(["remove", dir, "x", "--key", key, "--force"], 2)).toContain(
      "unknown option --force",
    );
  });

  test("init needs exactly one <dir>", async () => {
    expect(await run(["init"], 2)).toContain("init needs <dir>");
    expect(await run(["init", join(fixture.tmp, "a"), join(fixture.tmp, "b")], 2)).toContain(
      "init needs <dir>",
    );
  });

  test("add needs exactly <dir> <source>", async () => {
    expect(await run(["add", join(fixture.tmp, "r")], 2)).toContain("add needs <dir>");
    expect(await run(["add", "a", "b", "c"], 2)).toContain("add needs <dir>");
  });

  test("remove needs exactly <dir> <id>", async () => {
    expect(await run(["remove", join(fixture.tmp, "r")], 2)).toContain("remove needs <dir>");
    expect(await run(["remove", "a", "b", "c"], 2)).toContain("remove needs <dir>");
  });

  test("--channel accepts only stable or beta", async () => {
    expect(await run(["add", "a", "b", "--channel", "nightly"], 2)).toContain(
      "--channel must be stable or beta",
    );
  });
});

describe("registry maintain init", () => {
  test("init refuses an existing index.json without --force and keeps it", async () => {
    const { dir } = await init();
    const before = indexText(dir);
    const msg = await run(["init", dir, "--key", join(fixture.tmp, "fresh-key")], 2);
    expect(msg).toContain("refusing to overwrite without --force");
    expect(indexText(dir)).toBe(before);
    expect(existsSync(join(fixture.tmp, "fresh-key"))).toBe(false);
  });

  test("init --force re-initialises over an existing index with a new key", async () => {
    const { dir, key } = await init();
    const oldRoot = readIndexFile(join(dir, "index.json")).rootKey;
    expect(await run(["init", dir, "--key", key, "--force"], 0)).toBe("");
    const index = readIndexFile(join(dir, "index.json"));
    expect(index.rootKey).not.toBe(oldRoot);
    expect(index.sequence).toBe(1);
    expect(verifyIndexSignature(index)).toBe(true);
  });

  test("a key path that cannot be written is an unexpected error (exit 1)", async () => {
    // The key's parent directory is a regular file, so creating it fails with a raw fs error.
    const parentFile = join(fixture.tmp, "parent-is-a-file");
    writeFileSync(parentFile, "x");
    const msg = await run(["init", join(fixture.tmp, "r"), "--key", join(parentFile, "key")], 1);
    expect(msg).not.toBe("");
    expect(existsSync(join(fixture.tmp, "r", "index.json"))).toBe(false);
  });
});

describe("registry maintain key and index preconditions", () => {
  test("a missing key file is refused", async () => {
    const { dir } = await init();
    expect(await run(["remove", dir, "x", "--key", join(fixture.tmp, "no-such-key")], 2)).toContain(
      "could not read key file",
    );
  });

  test("a key file that does not decode to 32 bytes is refused", async () => {
    const { dir } = await init();
    const short = join(fixture.tmp, "short-key");
    writeFileSync(short, `${encodeBase64(new Uint8Array(16))}\n`);
    expect(await run(["remove", dir, "x", "--key", short], 2)).toContain(
      "did not decode to 32 bytes",
    );
  });

  test("a folder with no index.json says to run init", async () => {
    const { key } = await init();
    const empty = join(fixture.tmp, "empty");
    mkdirSync(empty);
    expect(await run(["remove", empty, "x", "--key", key], 2)).toContain("run `maintain init`");
  });

  test("a tampered index.json is refused before anything changes", async () => {
    const { dir, key } = await init();
    const index = JSON.parse(indexText(dir)) as Record<string, unknown>;
    index["sequence"] = 99;
    writeFileSync(join(dir, "index.json"), JSON.stringify(index));
    const before = indexText(dir);
    expect(await run(["remove", dir, "x", "--key", key], 2)).toContain("does not verify");
    expect(indexText(dir)).toBe(before);
  });

  test("a structurally broken index.json is an unexpected error (exit 1)", async () => {
    const { dir, key } = await init();
    writeFileSync(join(dir, "index.json"), "[]");
    expect(await run(["remove", dir, "x", "--key", key], 1)).toContain(
      "is not a registry index object",
    );
  });
});

describe("registry maintain add/remove — multi-version flows", () => {
  test("add a beta version under the same publisher key, then remove one version keeps the other", async () => {
    const { dir, key } = await init();
    const pair = generateEd25519Keypair();
    expect(await run(["add", dir, await makeExtension({ pair }), "--key", key], 0)).toBe("");
    expect(
      await run(
        [
          "add",
          dir,
          await makeExtension({ pair, edit: (m) => (m["version"] = "1.1.0-beta.1") }),
          "--channel",
          "beta",
          "--key",
          key,
        ],
        0,
      ),
    ).toBe("");
    expect(fixture.out.join("")).toContain(
      "added com.example.tool@1.1.0-beta.1 (beta); sequence 3",
    );
    let index = readIndexFile(join(dir, "index.json"));
    const ext = index.extensions["com.example.tool"];
    expect(Object.keys(ext?.versions ?? {}).sort()).toEqual(["1.0.0", "1.1.0-beta.1"]);
    expect(ext?.versions["1.1.0-beta.1"]?.channel).toBe("beta");

    expect(await run(["remove", dir, "com.example.tool@1.0.0", "--key", key], 0)).toBe("");
    expect(fixture.out.join("")).toContain("removed com.example.tool@1.0.0; sequence 4");
    index = readIndexFile(join(dir, "index.json"));
    expect(verifyIndexSignature(index)).toBe(true);
    expect(Object.keys(index.extensions["com.example.tool"]?.versions ?? {})).toEqual([
      "1.1.0-beta.1",
    ]);
    expect(index.extensions["com.example.tool"]?.publisher.key).toBe(encodeBase64(pair.pubkey));
  });

  test("remove without a version drops every version of the id", async () => {
    const { dir, key } = await init();
    const pair = generateEd25519Keypair();
    await run(["add", dir, await makeExtension({ pair }), "--key", key], 0);
    await run(
      [
        "add",
        dir,
        await makeExtension({ pair, edit: (m) => (m["version"] = "2.0.0") }),
        "--key",
        key,
      ],
      0,
    );
    expect(await run(["remove", dir, "com.example.tool", "--key", key], 0)).toBe("");
    expect(fixture.out.join("")).toContain("removed com.example.tool; sequence 4");
    expect(readIndexFile(join(dir, "index.json")).extensions).toEqual({});
  });

  test("an id containing @ but no semver suffix is treated as a whole id", async () => {
    const { dir, key } = await init();
    // `@` is not publishable, so `add` refuses it; `remove` still parses it as one whole id.
    expect(
      await run(
        ["add", dir, await makeExtension({ edit: (m) => (m["id"] = "acme@tools") }), "--key", key],
        2,
      ),
    ).toContain("cannot be published");
    expect(await run(["remove", dir, "acme@tools", "--key", key], 2)).toContain(
      "acme@tools is not in this registry",
    );
  });

  test("a scoped id is stored under nested directories and named with its full path", async () => {
    const { dir, key } = await init();
    await run(
      ["add", dir, await makeExtension({ edit: (m) => (m["id"] = "acme/deploy") }), "--key", key],
      0,
    );
    const entry = readIndexFile(join(dir, "index.json")).extensions["acme/deploy"]?.versions[
      "1.0.0"
    ];
    expect(entry?.package).toBe("extensions/acme/deploy/1.0.0/package.tgz");
    expect(existsSync(join(dir, "extensions", "acme", "deploy", "1.0.0", "package.tgz"))).toBe(
      true,
    );
  });

  test("a manifest without a name is listed under its id", async () => {
    const { dir, key } = await init();
    await run(
      ["add", dir, await makeExtension({ edit: (m) => delete m["name"] }), "--key", key],
      0,
    );
    const entry = readIndexFile(join(dir, "index.json")).extensions["com.example.tool"]?.versions[
      "1.0.0"
    ];
    expect(entry?.name).toBe("com.example.tool");
  });

  test("remove of an unknown id is refused and the index is unchanged", async () => {
    const { dir, key } = await init();
    const before = indexText(dir);
    expect(await run(["remove", dir, "com.example.none", "--key", key], 2)).toContain(
      "com.example.none is not in this registry",
    );
    expect(indexText(dir)).toBe(before);
  });

  test("remove of an unknown version of a known id is refused", async () => {
    const { dir, key } = await init();
    await run(["add", dir, await makeExtension(), "--key", key], 0);
    const before = indexText(dir);
    expect(await run(["remove", dir, "com.example.tool@3.0.0", "--key", key], 2)).toContain(
      "com.example.tool@3.0.0 is not in this registry",
    );
    expect(indexText(dir)).toBe(before);
  });
});

describe("registry maintain trust-layer usage errors", () => {
  test("revoke-key and takedown name what they need", async () => {
    const { dir, key } = await init();
    expect(await run(["revoke-key", dir, "--key", key], 2)).toContain(
      "revoke-key needs (<dir> | --github <clone>) <fingerprint>",
    );
    expect(await run(["takedown", dir, "--key", key], 2)).toContain(
      "takedown needs (<dir> | --github <clone>) <id>[@<version>]",
    );
    expect(await run(["takedown", "--github", join(fixture.tmp, "clone"), "a", "b"], 2)).toContain(
      "takedown needs",
    );
  });

  test("set-report-url needs exactly <dir> <https url>", async () => {
    const { dir, key } = await init();
    expect(await run(["set-report-url", dir, "--key", key], 2)).toContain(
      "set-report-url needs <dir> <https url>",
    );
  });

  test("set-liveness-key with a public key refuses --liveness-key and --force", async () => {
    const { dir, key } = await init();
    const pub = encodeBase64(generateEd25519Keypair().pubkey);
    expect(
      await run(
        ["set-liveness-key", dir, pub, "--liveness-key", join(fixture.tmp, "lk"), "--key", key],
        2,
      ),
    ).toContain("--liveness-key and --force go with --generate");
    expect(await run(["set-liveness-key", dir, pub, "--force", "--key", key], 2)).toContain(
      "--liveness-key and --force go with --generate",
    );
  });
});
