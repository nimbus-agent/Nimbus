import { afterEach, beforeEach, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeBase64, generateEd25519Keypair, signManifest } from "../../lib/extension-signing.ts";
import { runRegistryMaintain } from "../registry-maintain.ts";

type Keypair = { privkey: Uint8Array; pubkey: Uint8Array };

export interface ExtOpts {
  /** Publisher keypair; a fresh one when omitted. */
  pair?: Keypair;
  /** Applied to the manifest BEFORE signing. */
  edit?: (m: Record<string, unknown>) => void;
  /** Applied to the manifest AFTER signing (so the signature no longer matches, if it touches it). */
  postSign?: (m: Record<string, unknown>) => void;
  /** Raw text to write as the manifest instead of the JSON document. */
  rawManifest?: string;
  /** Write no entry file. */
  noEntry?: boolean;
}

export function indexText(dir: string): string {
  return readFileSync(join(dir, "index.json"), "utf8");
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupRegistryMaintainCoverageTests() {
  let tmp: string;

  let out: string[];

  let err: string[];

  const io = {
    stdout: (s: string) => void out.push(s),
    stderr: (s: string) => void err.push(s),
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nimbus-registry-maintain-cov-"));
    out = [];
    err = [];
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });

  let extCounter = 0;

  async function makeExtension(opts: ExtOpts = {}): Promise<string> {
    const dir = join(tmp, `ext-${String(extCounter++)}`);
    mkdirSync(join(dir, "dist"), { recursive: true });
    if (opts.noEntry !== true) writeFileSync(join(dir, "dist", "index.js"), "export default 1;\n");
    const pair = opts.pair ?? generateEd25519Keypair();
    const manifest: Record<string, unknown> = {
      id: "com.example.tool",
      name: "Example Tool",
      version: "1.0.0",
      entry: "dist/index.js",
      permissions: {},
      publisher: { id: "example", key: encodeBase64(pair.pubkey) },
    };
    opts.edit?.(manifest);
    manifest["signature"] = await signManifest(manifest, pair.privkey);
    opts.postSign?.(manifest);
    writeFileSync(
      join(dir, "nimbus.extension.json"),
      opts.rawManifest ?? JSON.stringify(manifest, null, 2),
    );
    return dir;
  }

  async function init(name = "reg"): Promise<{ dir: string; key: string }> {
    const dir = join(tmp, name);
    const key = join(tmp, `${name}-key`);
    expect(await runRegistryMaintain(["init", dir, "--key", key], io)).toBe(0);
    out.length = 0;
    err.length = 0;
    return { dir, key };
  }

  /** Run, expect `code`, and return stderr. */
  async function run(args: string[], code: number): Promise<string> {
    err.length = 0;
    expect(await runRegistryMaintain(args, io)).toBe(code);
    return err.join("");
  }

  return {
    get tmp() {
      return tmp;
    },
    get out() {
      return out;
    },
    get extCounter() {
      return extCounter;
    },
    makeExtension,
    init,
    run,
  };
}
