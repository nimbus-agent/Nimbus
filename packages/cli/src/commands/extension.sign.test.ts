import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseExtensionManifestForRegistry,
  publisherKeyFingerprint,
} from "@nimbus-dev/registry-format";
import { clearFixture } from "../../test/helpers/cli-mocks.ts";
import {
  decodeBase64,
  encodeBase64,
  generateEd25519Keypair,
  verifyManifestSignature,
} from "../lib/extension-signing.ts";
import {
  runExtensionKeygen,
  runExtensionSign,
  setupExtensionTests,
} from "./testing/extension.test-helpers.ts";

const { out } = setupExtensionTests();

beforeEach(() => {
  Object.defineProperty(process.stdin, "isTTY", {
    configurable: true,
    writable: true,
    value: true,
  });
});

// ---------------------------------------------------------------------------
// runExtensionKeygen
// ---------------------------------------------------------------------------
describe("runExtensionKeygen", () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), "nimbus-keygen-test-"));

  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
  });
  afterEach(() => {
    process.exitCode = 0;
    clearFixture();
  });

  test("generates a key to --out path and returns 0", async () => {
    const outPath = join(tmpRoot, `key-${Date.now()}`);
    const stderrChunks: string[] = [];
    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    process.stdout.write = (chunk: string | Uint8Array): boolean => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      return true;
    };
    process.stderr.write = (chunk: string | Uint8Array): boolean => {
      stderrChunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      return true;
    };
    try {
      const code = await runExtensionKeygen(["--out", outPath]);
      expect(code).toBe(0);
      // stdout should contain the base64 pubkey
      expect(stdoutChunks.join("").trim().length).toBeGreaterThan(0);
      expect(stderrChunks.join("")).toContain(`Public key file: ${outPath}.pub`);
    } finally {
      process.stdout.write = origWrite;
      process.stderr.write = origStderrWrite;
    }
  });

  test("EEXIST without --force returns 2 and writes to stderr", async () => {
    const outPath = join(tmpRoot, `key-exist-${Date.now()}`);
    // Write the file first so EEXIST fires
    const { privkey } = generateEd25519Keypair();
    writeFileSync(outPath, encodeBase64(privkey));
    const stderrChunks: string[] = [];
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk: string | Uint8Array): boolean => {
      stderrChunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      return true;
    };
    try {
      const code = await runExtensionKeygen(["--out", outPath]);
      expect(code).toBe(2);
      expect(stderrChunks.join("")).toContain("refusing to overwrite");
    } finally {
      process.stderr.write = origStderrWrite;
    }
  });

  test("--force overwrites an existing key and returns 0", async () => {
    const outPath = join(tmpRoot, `key-force-${Date.now()}`);
    const { privkey } = generateEd25519Keypair();
    writeFileSync(outPath, encodeBase64(privkey));
    const stdoutChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: string | Uint8Array): boolean => {
      stdoutChunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      return true;
    };
    try {
      const code = await runExtensionKeygen(["--out", outPath, "--force"]);
      expect(code).toBe(0);
    } finally {
      process.stdout.write = origWrite;
    }
  });

  test("non-EEXIST write error is re-thrown", async () => {
    // Write to a path whose parent is a FILE (not a directory) → triggers ENOTDIR (not EEXIST)
    const parentFile = join(tmpRoot, `not-a-dir-${Date.now()}`);
    writeFileSync(parentFile, "i am a file");
    // Attempt to write to parentFile/subkey — parentFile is a file, not a dir
    const outPath = join(parentFile, "subkey");
    await expect(runExtensionKeygen(["--out", outPath])).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// runExtensionSign
// ---------------------------------------------------------------------------
describe("runExtensionSign", () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), "nimbus-sign-test-"));

  beforeEach(() => {
    out.reset();
    process.exitCode = 0;
  });
  afterEach(() => {
    process.exitCode = 0;
    clearFixture();
  });

  test("missing extDir (no args) returns 2 with usage message", async () => {
    const stderrChunks: string[] = [];
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk: string | Uint8Array): boolean => {
      stderrChunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      return true;
    };
    try {
      const code = await runExtensionSign([]);
      expect(code).toBe(2);
      expect(stderrChunks.join("")).toContain("usage");
    } finally {
      process.stderr.write = origStderrWrite;
    }
  });

  test("extDir starts with '--' returns 2 with usage message", async () => {
    const stderrChunks: string[] = [];
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk: string | Uint8Array): boolean => {
      stderrChunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      return true;
    };
    try {
      const code = await runExtensionSign(["--some-flag"]);
      expect(code).toBe(2);
      expect(stderrChunks.join("")).toContain("usage");
    } finally {
      process.stderr.write = origStderrWrite;
    }
  });

  test("key file not found returns 2 with error message", async () => {
    const stderrChunks: string[] = [];
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk: string | Uint8Array): boolean => {
      stderrChunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      return true;
    };
    const extDir = join(tmpRoot, `sign-no-key-${Date.now()}`);
    try {
      const code = await runExtensionSign([extDir, "--key", join(tmpRoot, "nonexistent-key")]);
      expect(code).toBe(2);
      expect(stderrChunks.join("")).toContain("could not read key file");
    } finally {
      process.stderr.write = origStderrWrite;
    }
  });

  test("key file with wrong byte length returns 2", async () => {
    const stderrChunks: string[] = [];
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk: string | Uint8Array): boolean => {
      stderrChunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      return true;
    };
    // Write a key that is NOT 32 bytes (write a 16-byte value base64-encoded)
    const shortKey = new Uint8Array(16);
    const keyPath = join(tmpRoot, `short-key-${Date.now()}`);
    writeFileSync(keyPath, encodeBase64(shortKey));
    try {
      const code = await runExtensionSign(["/some/ext", "--key", keyPath]);
      expect(code).toBe(2);
      expect(stderrChunks.join("")).toContain("32 bytes");
    } finally {
      process.stderr.write = origStderrWrite;
    }
  });

  test("manifest file not found returns 2 with error message", async () => {
    const stderrChunks: string[] = [];
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk: string | Uint8Array): boolean => {
      stderrChunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      return true;
    };
    // Generate a valid 32-byte key
    const { privkey } = generateEd25519Keypair();
    const keyPath = join(tmpRoot, `valid-key-${Date.now()}`);
    writeFileSync(keyPath, encodeBase64(privkey));
    const extDir = join(tmpRoot, `ext-no-manifest-${Date.now()}`);
    try {
      const code = await runExtensionSign([extDir, "--key", keyPath]);
      expect(code).toBe(2);
      expect(stderrChunks.join("")).toContain("could not read manifest");
    } finally {
      process.stderr.write = origStderrWrite;
    }
  });

  test("happy path: signs manifest and returns 0", async () => {
    // Set up a valid key
    const { privkey } = generateEd25519Keypair();
    const keyPath = join(tmpRoot, `sign-key-${Date.now()}`);
    writeFileSync(keyPath, encodeBase64(privkey));

    // Set up a valid manifest directory + file
    const extDir = mkdtempSync(join(tmpRoot, "ext-sign-"));
    const manifestPath = join(extDir, "nimbus.extension.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({ id: "test.ext", version: "1.0.0", name: "Test Extension" }),
    );

    const code = await runExtensionSign([extDir, "--key", keyPath]);
    expect(code).toBe(0);
  });

  test("happy path: strips existing signature before signing", async () => {
    // Covers the `delete parsed['signature']` branch
    const { privkey } = generateEd25519Keypair();
    const keyPath = join(tmpRoot, `sign-key2-${Date.now()}`);
    writeFileSync(keyPath, encodeBase64(privkey));

    const extDir = mkdtempSync(join(tmpRoot, "ext-sign2-"));
    const manifestPath = join(extDir, "nimbus.extension.json");
    // Include an existing signature field that should be stripped then replaced
    writeFileSync(
      manifestPath,
      JSON.stringify({
        id: "test.ext2",
        version: "1.0.0",
        name: "Test2",
        signature: "old-signature",
      }),
    );

    const code = await runExtensionSign([extDir, "--key", keyPath]);
    expect(code).toBe(0);
    // Re-read manifest and verify the signature is a new value (not the old one)
    const { readFileSync: rfs } = await import("node:fs");
    const updated = JSON.parse(rfs(manifestPath, "utf8")) as Record<string, unknown>;
    expect(updated["signature"]).not.toBe("old-signature");
    expect(typeof updated["signature"]).toBe("string");
  });
});

describe("runExtensionSign author metadata", () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), "nimbus-sign-meta-test-"));
  async function signRefused(field: Record<string, unknown>): Promise<{
    code: number;
    stderr: string;
    original: string;
    after: string;
  }> {
    const { privkey } = generateEd25519Keypair();
    const keyPath = join(tmpRoot, `sign-key-meta-${Math.random().toString(36).slice(2)}`);
    writeFileSync(keyPath, encodeBase64(privkey));
    const extDir = mkdtempSync(join(tmpRoot, "ext-sign-meta-"));
    const manifestPath = join(extDir, "nimbus.extension.json");
    const original = JSON.stringify({ id: "t.ext", version: "1.0.0", name: "T", ...field });
    writeFileSync(manifestPath, original);
    const errs: string[] = [];
    const real = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((s: string) => {
      errs.push(String(s));
      return true;
    }) as typeof process.stderr.write;
    let code: number;
    try {
      code = await runExtensionSign([extDir, "--key", keyPath]);
    } finally {
      process.stderr.write = real;
    }
    return { code, stderr: errs.join(""), original, after: readFileSync(manifestPath, "utf8") };
  }

  test("a malformed license is refused before any write", async () => {
    const r = await signRefused({ license: "MIT OR" });
    expect(r.code).toBe(2);
    expect(r.stderr).toBe(
      "manifest license is invalid: license is not an SPDX license expression; fix it before signing\n",
    );
    expect(r.after).toBe(r.original);
  });

  test("a malformed funding field is refused before any write", async () => {
    const r = await signRefused({ funding: "not-array" });
    expect(r.code).toBe(2);
    expect(r.stderr).toBe(
      "manifest funding is invalid: funding must be an array; fix it before signing\n",
    );
    expect(r.after).toBe(r.original);
  });
});

describe("runExtensionSign publisher key", () => {
  const root = mkdtempSync(join(tmpdir(), "nimbus-sign-pub-"));
  const makeKey = (): { path: string; pub: string } => {
    const { privkey, pubkey } = generateEd25519Keypair();
    const path = join(root, `key-${Math.random().toString(36).slice(2)}`);
    writeFileSync(path, encodeBase64(privkey));
    return { path, pub: encodeBase64(pubkey) };
  };
  const makeExt = (manifest: Record<string, unknown>): { dir: string; manifestPath: string } => {
    const dir = mkdtempSync(join(root, "ext-"));
    const manifestPath = join(dir, "nimbus.extension.json");
    writeFileSync(manifestPath, JSON.stringify(manifest));
    return { dir, manifestPath };
  };
  const readManifest = (path: string): Record<string, unknown> =>
    JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;

  beforeEach(() => {
    out.reset();
  });

  test("fills publisher.key from the signing key, then signs a manifest the registry parser accepts", async () => {
    const key = makeKey();
    const { dir, manifestPath } = makeExt({
      id: "acme/echo",
      version: "0.1.0",
      publisher: { id: "acme" },
    });
    expect(await runExtensionSign([dir, "--key", key.path])).toBe(0);
    const written = readManifest(manifestPath);
    expect(written["publisher"]).toEqual({ id: "acme", key: key.pub });
    const { manifest } = parseExtensionManifestForRegistry(readFileSync(manifestPath, "utf8"));
    expect(manifest.publisher?.key).toBe(key.pub);
    await verifyManifestSignature(
      written as { publisher?: { id: string; key: string }; signature?: string },
      decodeBase64(key.pub),
    );
  });

  test("a matching publisher.key is left alone and signing succeeds", async () => {
    const key = makeKey();
    const { dir, manifestPath } = makeExt({
      id: "acme/echo",
      version: "0.1.0",
      publisher: { id: "acme", key: key.pub },
    });
    expect(await runExtensionSign([dir, "--key", key.path])).toBe(0);
    expect(readManifest(manifestPath)["publisher"]).toEqual({ id: "acme", key: key.pub });
    expect(typeof readManifest(manifestPath)["signature"]).toBe("string");
  });

  test("a differing publisher.key is refused with both fingerprints and the file untouched", async () => {
    const signing = makeKey();
    const other = makeKey();
    const { dir, manifestPath } = makeExt({
      id: "acme/echo",
      version: "0.1.0",
      publisher: { id: "acme", key: other.pub },
    });
    const before = readFileSync(manifestPath, "utf8");
    const chunks: string[] = [];
    const orig = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk: string | Uint8Array): boolean => {
      chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
      return true;
    };
    try {
      expect(await runExtensionSign([dir, "--key", signing.path])).toBe(2);
    } finally {
      process.stderr.write = orig;
    }
    const msg = chunks.join("");
    expect(msg).toContain(publisherKeyFingerprint(other.pub));
    expect(msg).toContain(publisherKeyFingerprint(signing.pub));
    expect(readFileSync(manifestPath, "utf8")).toBe(before);
  });

  test("a manifest with no publisher is signed as before, gaining no publisher", async () => {
    const key = makeKey();
    const { dir, manifestPath } = makeExt({ id: "plain.ext", version: "1.0.0" });
    expect(await runExtensionSign([dir, "--key", key.path])).toBe(0);
    const written = readManifest(manifestPath);
    expect(written["publisher"]).toBeUndefined();
    expect(typeof written["signature"]).toBe("string");
  });
});
