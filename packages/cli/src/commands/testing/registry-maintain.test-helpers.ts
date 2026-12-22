import { afterEach, beforeEach, expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publicKeyFromSeed } from "@nimbus-dev/registry-format";
import { encodeBase64, generateEd25519Keypair, signManifest } from "../../lib/extension-signing.ts";
import { runRegistryMaintain } from "../registry-maintain.ts";

export const sha = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupRegistryMaintainTests() {
  let tmp: string;

  let out: string[];

  let err: string[];

  const io = {
    stdout: (s: string) => void out.push(s),
    stderr: (s: string) => void err.push(s),
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nimbus-registry-maintain-"));
    out = [];
    err = [];
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });

  async function makeExtension(
    name: string,
    opts: {
      version?: string;
      signed?: boolean;
      seed?: Uint8Array;
      id?: string;
      suite?: boolean;
    } = {},
  ): Promise<string> {
    const dir = join(tmp, name);
    mkdirSync(join(dir, "dist"), { recursive: true });
    if (opts.suite === true) {
      mkdirSync(join(dir, "evals"), { recursive: true });
      writeFileSync(
        join(dir, "evals", "basic.eval.json"),
        JSON.stringify({ format: 1, name: "basic", cases: [] }),
      );
    }
    writeFileSync(join(dir, "dist", "index.js"), "export default 1;\n");
    const pair = opts.seed === undefined ? generateEd25519Keypair() : undefined;
    const privkey = opts.seed ?? (pair as { privkey: Uint8Array }).privkey;
    const pubkey = pair?.pubkey ?? publicKeyFromSeed(privkey);
    const manifest: Record<string, unknown> = {
      id: opts.id ?? "com.example.tool",
      name: "Example Tool",
      version: opts.version ?? "1.0.0",
      entry: "dist/index.js",
      permissions: {},
    };
    if (opts.signed !== false) {
      manifest["publisher"] = { id: "example", key: encodeBase64(pubkey) };
      manifest["signature"] = await signManifest(manifest, privkey);
    }
    writeFileSync(join(dir, "nimbus.extension.json"), JSON.stringify(manifest, null, 2));
    return dir;
  }

  async function init(name = "reg"): Promise<{ dir: string; key: string }> {
    const dir = join(tmp, name);
    const key = join(tmp, `${name}-key`);
    expect(await runRegistryMaintain(["init", dir, "--key", key], io)).toBe(0);
    return { dir, key };
  }

  return {
    get tmp() {
      return tmp;
    },
    get out() {
      return out;
    },
    get err() {
      return err;
    },
    io,
    makeExtension,
    init,
  };
}
