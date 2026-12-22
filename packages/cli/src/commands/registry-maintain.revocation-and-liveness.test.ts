import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  parseTrustStatement,
  publicKeyFromSeed,
  publisherKeyFingerprint,
  verifyIndexSignature,
  verifyTrustStatement,
} from "@nimbus-dev/registry-format";
import { encodeBase64, generateEd25519Keypair } from "../lib/extension-signing.ts";
import { readIndexFile } from "../lib/registry-index.ts";
import { runRegistryMaintain } from "./registry-maintain.ts";
import { setupRegistryMaintainTests } from "./testing/registry-maintain.test-helpers.ts";

const fixture = setupRegistryMaintainTests();
const { io, makeExtension, init } = fixture;

describe("registry maintain revoke-key / takedown / set-report-url (trust layer PR 4a)", () => {
  const PUB_SEED = new Uint8Array(32).fill(51);
  const fpOf = (seed: Uint8Array): string =>
    publisherKeyFingerprint(encodeBase64(publicKeyFromSeed(seed)));

  async function registryWithExtension() {
    const { dir, key } = await init();
    await runRegistryMaintain(
      ["add", dir, await makeExtension("a", { seed: PUB_SEED }), "--key", key],
      io,
    );
    return { dir, key };
  }

  test("revoke-key signs a registry-root revocation into the index and re-signs it", async () => {
    const { dir, key } = await registryWithExtension();
    const code = await runRegistryMaintain(
      [
        "revoke-key",
        dir,
        fpOf(PUB_SEED),
        "--publisher",
        "example",
        "--reason",
        "leaked",
        "--key",
        key,
      ],
      io,
    );
    expect(code).toBe(0);
    const index = readIndexFile(join(dir, "index.json"));
    expect(verifyIndexSignature(index)).toBe(true);
    const [s] = (index.statements as unknown[]) ?? [];
    expect(s).toMatchObject({
      kind: "key.revoke",
      keyFingerprint: fpOf(PUB_SEED),
      reason: "leaked",
    });
    expect(verifyTrustStatement(parseTrustStatement(s), { registryRootKey: index.rootKey })).toBe(
      "registry",
    );
  });

  test("running it again is a no-op that says the block is already there", async () => {
    const { dir, key } = await registryWithExtension();
    const args = [
      "revoke-key",
      dir,
      fpOf(PUB_SEED),
      "--publisher",
      "example",
      "--reason",
      "leaked",
      "--key",
      key,
    ];
    await runRegistryMaintain(args, io);
    const sequence = readIndexFile(join(dir, "index.json")).sequence;
    fixture.out.length = 0;
    expect(await runRegistryMaintain(args, io)).toBe(0);
    expect(fixture.out.join("")).toContain("already");
    expect(readIndexFile(join(dir, "index.json")).sequence).toBe(sequence);
  });

  test("takedown takes the publisher the index binds; an unindexed id needs --publisher", async () => {
    const { dir, key } = await registryWithExtension();
    expect(
      await runRegistryMaintain(
        ["takedown", dir, "com.example.tool@1.0.0", "--reason", "malware", "--key", key],
        io,
      ),
    ).toBe(0);
    const [s] = (readIndexFile(join(dir, "index.json")).statements as unknown[]) ?? [];
    expect(s).toMatchObject({
      kind: "extension.takedown",
      extensionId: "com.example.tool",
      publisherId: "example",
      versions: ["1.0.0"],
    });
    fixture.err.length = 0;
    expect(
      await runRegistryMaintain(
        ["takedown", dir, "gone.tool", "--reason", "malware", "--key", key],
        io,
      ),
    ).toBe(2);
    expect(fixture.err.join("")).toContain("--publisher");
  });

  test("--github writes a request file into the clone and touches no index", async () => {
    const clone = join(fixture.tmp, "clone");
    mkdirSync(clone, { recursive: true });
    const code = await runRegistryMaintain(
      ["takedown", "--github", clone, "com.example.tool", "--reason", "malware"],
      io,
    );
    expect(code).toBe(0);
    const files = readdirSync(join(clone, "trust-requests"));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^takedown-com\.example\.tool-[0-9a-f]{8}\.json$/);
    expect(JSON.parse(readFileSync(join(clone, "trust-requests", files[0] ?? ""), "utf8"))).toEqual(
      {
        kind: "extension.takedown",
        extensionId: "com.example.tool",
        versions: "*",
        reason: "malware",
      },
    );
    expect(fixture.out.join("")).toContain("pull request");
    // The identical request again: already requested, nothing written.
    fixture.out.length = 0;
    expect(
      await runRegistryMaintain(
        ["takedown", "--github", clone, "com.example.tool", "--reason", "malware"],
        io,
      ),
    ).toBe(0);
    expect(fixture.out.join("")).toContain("already requested");
    expect(readdirSync(join(clone, "trust-requests"))).toHaveLength(1);
    // A different block for the same id (another version) gets its own file.
    expect(
      await runRegistryMaintain(
        ["takedown", "--github", clone, "com.example.tool@1.1.0", "--reason", "malware"],
        io,
      ),
    ).toBe(0);
    expect(readdirSync(join(clone, "trust-requests"))).toHaveLength(2);
  });

  test("--github names a request for a long extension id within the 64-character limit", async () => {
    const clone = join(fixture.tmp, "clone");
    mkdirSync(clone, { recursive: true });
    const longId = `com.example.${"a".repeat(60)}`;
    expect(
      await runRegistryMaintain(
        ["takedown", "--github", clone, longId, "--reason", "malware", "--publisher", "acme"],
        io,
      ),
    ).toBe(0);
    const files = readdirSync(join(clone, "trust-requests"));
    expect(files).toHaveLength(1);
    expect((files[0] ?? "").replace(/\.json$/, "").length).toBeLessThanOrEqual(64);
  });

  test("set-report-url sets an https report URL; init --report-url too; http is refused", async () => {
    const { dir, key } = await init();
    expect(
      await runRegistryMaintain(
        ["set-report-url", dir, "https://example.com/report", "--key", key],
        io,
      ),
    ).toBe(0);
    expect(readIndexFile(join(dir, "index.json")).reportUrl).toBe("https://example.com/report");
    expect(
      await runRegistryMaintain(
        ["set-report-url", dir, "http://example.com/report", "--key", key],
        io,
      ),
    ).toBe(2);
    const second = join(fixture.tmp, "reg2");
    expect(
      await runRegistryMaintain(
        [
          "init",
          second,
          "--key",
          join(fixture.tmp, "reg2-key"),
          "--report-url",
          "https://example.com/r2",
        ],
        io,
      ),
    ).toBe(0);
    expect(readIndexFile(join(second, "index.json")).reportUrl).toBe("https://example.com/r2");
  });

  test("USAGE lists set-liveness-key, --report-url and --liveness-key", async () => {
    expect(await runRegistryMaintain(["nope"], io)).toBe(2);
    const usage = fixture.err.join("");
    expect(usage).toContain("set-liveness-key");
    expect(usage).toContain("--report-url");
    expect(usage).toContain("--liveness-key");
  });
});

describe("registry maintain set-liveness-key", () => {
  const PUB_SEED = new Uint8Array(32).fill(52);
  const livenessPub = (seedFill: number): string =>
    encodeBase64(publicKeyFromSeed(new Uint8Array(32).fill(seedFill)));

  async function populated() {
    const { dir, key } = await init();
    expect(
      await runRegistryMaintain(
        ["add", dir, await makeExtension("a", { seed: PUB_SEED }), "--key", key],
        io,
      ),
    ).toBe(0);
    expect(
      await runRegistryMaintain(["set-report-url", dir, "https://example.com/r", "--key", key], io),
    ).toBe(0);
    const fp = publisherKeyFingerprint(encodeBase64(publicKeyFromSeed(PUB_SEED)));
    expect(
      await runRegistryMaintain(
        ["revoke-key", dir, fp, "--publisher", "example", "--reason", "leaked", "--key", key],
        io,
      ),
    ).toBe(0);
    fixture.out.length = 0;
    return { dir, key };
  }

  test("an existing registry opts in: every field is carried and only livenessKey is added", async () => {
    const { dir, key } = await populated();
    const before = readIndexFile(join(dir, "index.json"));
    const pub = livenessPub(7);
    expect(await runRegistryMaintain(["set-liveness-key", dir, pub, "--key", key], io)).toBe(0);
    const after = readIndexFile(join(dir, "index.json"));
    expect(verifyIndexSignature(after)).toBe(true);
    expect(after.sequence).toBe(before.sequence + 1);
    expect(after.livenessKey).toBe(pub);
    const { signature: _a, sequence: _b, generatedAt: _c, livenessKey: _d, ...rest } = after;
    const { signature: _e, sequence: _f, generatedAt: _g, ...was } = before;
    expect(rest).toEqual(was);
    expect(after.reportUrl).toBe("https://example.com/r");
    expect(Array.isArray(after.statements)).toBe(true);
    expect(Object.keys(after.extensions)).toEqual(Object.keys(before.extensions));
    expect(fixture.out.join("")).toContain(`liveness fingerprint: ${publisherKeyFingerprint(pub)}`);
  });

  test("a later add carries the liveness key", async () => {
    const { dir, key } = await populated();
    const pub = livenessPub(8);
    await runRegistryMaintain(["set-liveness-key", dir, pub, "--key", key], io);
    const ext = await makeExtension("b", { seed: PUB_SEED, version: "1.1.0" });
    expect(await runRegistryMaintain(["add", dir, ext, "--key", key], io)).toBe(0);
    expect(readIndexFile(join(dir, "index.json")).livenessKey).toBe(pub);
  });

  test.each([
    ["not base64 of 32 bytes", "abc"],
    ["44 characters with no padding", "A".repeat(44)],
    ["43 characters then a letter", `${"A".repeat(43)}A`],
  ])("refuses a public key that is %s", async (_what, bad) => {
    const { dir, key } = await init();
    const before = readFileSync(join(dir, "index.json"), "utf8");
    expect(await runRegistryMaintain(["set-liveness-key", dir, bad, "--key", key], io)).toBe(2);
    expect(readFileSync(join(dir, "index.json"), "utf8")).toBe(before);
  });

  test("refuses the registry's own root key as the liveness key", async () => {
    const { dir, key } = await init();
    const root = readIndexFile(join(dir, "index.json")).rootKey;
    const before = readFileSync(join(dir, "index.json"), "utf8");
    expect(await runRegistryMaintain(["set-liveness-key", dir, root, "--key", key], io)).toBe(2);
    expect(fixture.err.join("")).toContain("root key");
    expect(readFileSync(join(dir, "index.json"), "utf8")).toBe(before);
  });

  /** The same 32 bytes spelled with non-zero padding bits in the last character. */
  const alias = (k: string): string => {
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    return `${k.slice(0, 42)}${chars[chars.indexOf(k[42] as string) + 1]}=`;
  };

  test("a non-canonical alias of the root key is refused as the root key", async () => {
    const { dir, key } = await init();
    const root = readIndexFile(join(dir, "index.json")).rootKey;
    const before = readFileSync(join(dir, "index.json"), "utf8");
    expect(alias(root)).not.toBe(root);
    expect(Buffer.from(alias(root), "base64").equals(Buffer.from(root, "base64"))).toBe(true);
    expect(
      await runRegistryMaintain(["set-liveness-key", dir, alias(root), "--key", key], io),
    ).toBe(2);
    expect(fixture.err.join("")).toContain("root key");
    expect(readFileSync(join(dir, "index.json"), "utf8")).toBe(before);
  });

  test("a non-canonical liveness key is refused as malformed", async () => {
    const { dir, key } = await init();
    expect(
      await runRegistryMaintain(["set-liveness-key", dir, alias(livenessPub(3)), "--key", key], io),
    ).toBe(2);
    expect(fixture.err.join("")).toContain("canonical");
  });

  test("--generate says to keep the key file outside every clone", async () => {
    const { dir, key } = await init();
    await runRegistryMaintain(
      [
        "set-liveness-key",
        dir,
        "--generate",
        "--liveness-key",
        join(fixture.tmp, "lk2"),
        "--key",
        key,
      ],
      io,
    );
    expect(fixture.out.join("")).toContain("outside every clone");
  });

  test("needs exactly one of a public key and --generate", async () => {
    const { dir, key } = await init();
    expect(await runRegistryMaintain(["set-liveness-key", dir, "--key", key], io)).toBe(2);
    expect(
      await runRegistryMaintain(
        ["set-liveness-key", dir, livenessPub(9), "--generate", "--key", key],
        io,
      ),
    ).toBe(2);
  });

  test("--generate writes a 0600 key file, signs its public half, prints no seed, and needs --force to overwrite", async () => {
    const { dir, key } = await init();
    const lk = join(fixture.tmp, "lk");
    expect(
      await runRegistryMaintain(
        ["set-liveness-key", dir, "--generate", "--liveness-key", lk, "--key", key],
        io,
      ),
    ).toBe(0);
    const seedText = readFileSync(lk, "utf8").trim();
    const pub = encodeBase64(publicKeyFromSeed(new Uint8Array(Buffer.from(seedText, "base64"))));
    expect(readIndexFile(join(dir, "index.json")).livenessKey).toBe(pub);
    expect(fixture.out.join("")).not.toContain(seedText);
    expect(fixture.out.join("")).toContain(lk);
    if (process.platform !== "win32") expect(statSync(lk).mode & 0o777).toBe(0o600);
    const sequence = readIndexFile(join(dir, "index.json")).sequence;
    fixture.err.length = 0;
    expect(
      await runRegistryMaintain(
        ["set-liveness-key", dir, "--generate", "--liveness-key", lk, "--key", key],
        io,
      ),
    ).toBe(2);
    expect(fixture.err.join("")).toContain("without --force");
    expect(readFileSync(lk, "utf8").trim()).toBe(seedText);
    expect(readIndexFile(join(dir, "index.json")).sequence).toBe(sequence);
    expect(
      await runRegistryMaintain(
        ["set-liveness-key", dir, "--generate", "--liveness-key", lk, "--force", "--key", key],
        io,
      ),
    ).toBe(0);
    expect(readFileSync(lk, "utf8").trim()).not.toBe(seedText);
  });

  test("--generate refuses a key path inside <dir> or equal to the root key", async () => {
    const { dir, key } = await init();
    for (const lk of [join(dir, "lk"), key]) {
      fixture.err.length = 0;
      expect(
        await runRegistryMaintain(
          ["set-liveness-key", dir, "--generate", "--liveness-key", lk, "--key", key, "--force"],
          io,
        ),
      ).toBe(2);
      expect(readIndexFile(join(dir, "index.json")).sequence).toBe(1);
    }
    expect(existsSync(join(dir, "lk"))).toBe(false);
  });

  test("refuses when the root key is the wrong one", async () => {
    const { dir } = await init();
    const other = join(fixture.tmp, "other-key");
    writeFileSync(other, `${encodeBase64(generateEd25519Keypair().privkey)}\n`);
    expect(
      await runRegistryMaintain(["set-liveness-key", dir, livenessPub(5), "--key", other], io),
    ).toBe(2);
    expect(fixture.err.join("")).toContain("different key");
  });
});
