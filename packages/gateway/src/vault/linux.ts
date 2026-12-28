import { spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import type { Writable } from "node:stream";

import { compareVaultKeysAlphabetically, validateVaultKeyOrThrow } from "./key-format.ts";
import type { NimbusVault } from "./nimbus-vault.ts";

export const SECRET_TOOL_FALLBACK_PATH = "/usr/bin/secret-tool";

const LABEL_PREFIX = "Nimbus: ";

/** `which`/`exists` default to the live host; a test passes its own to reach every branch. */
export function resolveSecretToolExecutable(
  which: (bin: string) => string | null = Bun.which,
  exists: (path: string) => boolean = existsSync,
): string | null {
  const w = which("secret-tool");
  if (w !== null && w.length > 0) {
    return w;
  }
  if (exists(SECRET_TOOL_FALLBACK_PATH)) {
    return SECRET_TOOL_FALLBACK_PATH;
  }
  return null;
}

function secretToolExecutable(): string {
  return resolveSecretToolExecutable() ?? SECRET_TOOL_FALLBACK_PATH;
}

/**
 * The argv prefix every `secret-tool` invocation starts with, re-resolved on EVERY call. A test
 * substitutes a stand-in (a script run by the bun binary) so the vault's own spawn/stdin/exit-code
 * handling can be exercised without the real keyring; production passes nothing.
 */
export type SecretToolCommand = () => readonly [string, ...string[]];

const defaultSecretToolCommand: SecretToolCommand = () => [secretToolExecutable()];

function nimbusLabel(key: string): string {
  return `${LABEL_PREFIX}${key}`;
}

export function extractNimbusVaultKeysFromSecretToolSearchOutput(
  stdout: string,
  stderr?: string,
): string[] {
  const keys = new Set<string>();
  const labelLine = /^label = Nimbus: (.+)$/gm;
  for (const m of stdout.matchAll(labelLine)) {
    const k = m[1]?.trim() ?? "";
    if (k.length > 0) {
      keys.add(k);
    }
  }
  if (stderr !== undefined && stderr.length > 0) {
    const nimbusKeyAttr = /^attribute\.nimbus-key = (.+)$/gm;
    for (const m of stderr.matchAll(nimbusKeyAttr)) {
      const k = m[1]?.trim() ?? "";
      if (k.length > 0) {
        keys.add(k);
      }
    }
  }
  return Array.from(keys).sort(compareVaultKeysAlphabetically);
}

/**
 * Writes `value` to a child's stdin, ends it, and tells whether the child took it whole. A read has no value, so it has
 * nothing to lose, but its stream's error still needs a listener: unheard it would take the process down.
 *
 * Bun may destroy the stream of a child that has gone before the write ended, and then only the write's callback gets
 * the EPIPE. So the answer waits for the callback and for the stream's close, or until `boundMs` after the child itself
 * has closed, which does not wait for its stdin. The error is never kept: its message stays here.
 */
export async function stdinTaken(
  child: EventEmitter,
  stream: Writable,
  value: string | undefined,
  boundMs = 1000,
): Promise<boolean> {
  let failed = false;
  stream.on("error", () => {
    failed = true;
  });
  const closed = new Promise<void>((done) => stream.once("close", () => done()));
  const bound = new Promise<void>((done) => {
    child.once("close", () => setTimeout(done, boundMs).unref());
  });
  const written = new Promise<void>((done) => {
    if (value === undefined) return done();
    stream.write(value, "utf8", (error) => {
      if (error) failed = true;
      done();
    });
  });
  stream.end();
  await Promise.race([Promise.all([closed, written]), bound]);
  return value === undefined || !failed;
}

function spawnSecretTool(
  command: SecretToolCommand,
  args: string[],
  options: { stdin?: string; captureStderr: boolean },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const stdio: ["pipe", "pipe", "pipe" | "ignore"] = options.captureStderr
      ? ["pipe", "pipe", "pipe"]
      : ["pipe", "pipe", "ignore"];
    const [executable, ...prefix] = command();
    // windows-console-ok: `vault/linux.ts` runs only on Linux, where the flag is ignored.
    const child = spawn(executable, [...prefix, ...args], { stdio });
    const outStream = child.stdout;
    const inStream = child.stdin;
    if (outStream === null || inStream === null) {
      reject(new Error("Vault spawn: missing stdio pipes"));
      return;
    }
    let stdout = "";
    let stderr = "";
    outStream.setEncoding("utf8");
    outStream.on("data", (c: string) => {
      stdout += c;
    });
    if (child.stderr) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (c: string) => {
        stderr += c;
      });
    }
    (child as unknown as EventEmitter).on("error", (err: Error) => {
      reject(err);
    });
    // A secret-tool that exits before reading all of its stdin makes the write fail (EPIPE). For a store that means
    // the value was not taken whole, even if the tool then exits 0, so the call is refused. A value that fits the pipe
    // buffer is accepted by the OS before the tool reads it: a tool that drops one is caught only by its exit code.
    const taken = stdinTaken(child as unknown as EventEmitter, inStream, options.stdin);
    (child as unknown as EventEmitter).on("close", (code: number | null) => {
      void taken.then((whole) => {
        if (whole) resolve({ code, stdout, stderr });
        else reject(new Error("Vault operation failed"));
      });
    });
  });
}

async function runSecretTool(
  command: SecretToolCommand,
  args: string[],
  stdin?: string,
): Promise<string> {
  const r =
    stdin === undefined
      ? await spawnSecretTool(command, args, { captureStderr: false })
      : await spawnSecretTool(command, args, { stdin, captureStderr: false });
  if (r.code === 0) {
    return r.stdout;
  }
  throw new Error("Vault operation failed");
}

export class LinuxSecretToolVault implements NimbusVault {
  constructor(private readonly command: SecretToolCommand = defaultSecretToolCommand) {}

  async set(key: string, value: string): Promise<void> {
    validateVaultKeyOrThrow(key);
    await runSecretTool(
      this.command,
      ["store", "--label", nimbusLabel(key), "application", "nimbus", "nimbus-key", key],
      value,
    );
  }

  async get(key: string): Promise<string | null> {
    validateVaultKeyOrThrow(key);
    try {
      const out = await runSecretTool(this.command, [
        "lookup",
        "application",
        "nimbus",
        "nimbus-key",
        key,
      ]);
      return out.replace(/\n$/, "");
    } catch {
      return null;
    }
  }

  /**
   * A search, not a lookup: it also lists an item of a locked keyring, which a lookup whose unlock
   * was cancelled passes over as if it were not there. A failure is said on stderr.
   */
  async holdsNothing(key: string): Promise<boolean> {
    validateVaultKeyOrThrow(key);
    try {
      const args = ["search", "--all", "application", "nimbus", "nimbus-key", key];
      const r = await spawnSecretTool(this.command, args, { captureStderr: true });
      const said = `${r.stdout}${r.stderr}`.trim() !== "";
      return !said && (r.code === 0 || r.code === 1);
    } catch {
      return false;
    }
  }

  async delete(key: string): Promise<void> {
    validateVaultKeyOrThrow(key);
    try {
      await runSecretTool(this.command, ["clear", "application", "nimbus", "nimbus-key", key]);
    } catch {
      /* treat as no-op if missing */
    }
  }

  /** Every key, or null when the search failed, which {@link listKeys} cannot say. */
  async listKeysOrNull(): Promise<string[] | null> {
    try {
      const args = ["search", "--all", "application", "nimbus"];
      const r = await spawnSecretTool(this.command, args, { captureStderr: true });
      const silent = `${r.stdout}${r.stderr}`.trim() === "";
      if (r.code !== 0 && !(r.code === 1 && silent)) return null;
      return extractNimbusVaultKeysFromSecretToolSearchOutput(r.stdout, r.stderr);
    } catch {
      return null;
    }
  }

  async listKeys(prefix?: string): Promise<string[]> {
    let stdout: string;
    let stderr: string;
    try {
      const r = await spawnSecretTool(this.command, ["search", "--all", "application", "nimbus"], {
        captureStderr: true,
      });
      if (r.code !== 0) {
        return [];
      }
      stdout = r.stdout;
      stderr = r.stderr;
    } catch {
      return [];
    }
    const keys = extractNimbusVaultKeysFromSecretToolSearchOutput(stdout, stderr);
    if (prefix === undefined || prefix.length === 0) {
      return keys;
    }
    return keys.filter((k) => k.startsWith(prefix));
  }
}
