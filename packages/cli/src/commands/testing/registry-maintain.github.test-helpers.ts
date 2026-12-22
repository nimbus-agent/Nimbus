import { afterEach, beforeEach } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import type { MaintainBuild } from "../registry-maintain.ts";
import { runRegistryMaintain } from "../registry-maintain.ts";

export const SHA = "0123456789abcdef0123456789abcdef01234567";
export const DEV: MaintainBuild = { releaseCommit: undefined, version: "9.9.9" };

export function workflow(
  dir: string,
  name: string,
): { text: string; doc: Record<string, unknown> } {
  const text = readFileSync(join(dir, ".github", "workflows", name), "utf8");
  return { text, doc: parseYaml(text) as Record<string, unknown> };
}

export type Step = { name?: string; uses?: string; run?: string; with?: Record<string, unknown> };
export function job(doc: Record<string, unknown>, name: string): Record<string, unknown> {
  return (doc["jobs"] as Record<string, Record<string, unknown>>)[name] as Record<string, unknown>;
}
export function steps(doc: Record<string, unknown>, name: string): Step[] {
  return job(doc, name)["steps"] as Step[];
}
export function usesStep(doc: Record<string, unknown>, name: string, prefix: string): Step {
  const s = steps(doc, name).find((x) => x.uses?.startsWith(prefix));
  if (s === undefined) throw new Error(`no ${prefix} step in ${name}`);
  return s;
}
/** Every non-empty line of every `run:` body in the job, trimmed. */
export function runLines(doc: Record<string, unknown>, name: string): string[] {
  return steps(doc, name)
    .flatMap((s) => (s.run ?? "").split("\n"))
    .map((l) => l.trim())
    .filter((l) => l !== "");
}
export const GATEWAY_PATH = `\${{ github.workspace }}/nimbus-gateway-linux-x64`;
export function checkoutStep(doc: Record<string, unknown>, name: string): Step {
  const s = steps(doc, name).find((x) => x.uses?.startsWith("actions/checkout@"));
  if (s === undefined) throw new Error("no checkout step");
  return s;
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupRegistryMaintainGithubTests() {
  let tmp: string;

  let out: string[];

  let err: string[];

  const io = {
    stdout: (s: string) => void out.push(s),
    stderr: (s: string) => void err.push(s),
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nimbus-registry-init-github-"));
    out = [];
    err = [];
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });

  async function initGithub(
    extra: string[] = ["--action-ref", SHA],
    build: MaintainBuild = DEV,
  ): Promise<{ dir: string; key: string; liveness: string; site: string; code: number }> {
    const dir = join(tmp, "reg");
    const key = join(tmp, "reg-key");
    // Never the default under the real home directory.
    const liveness = join(tmp, "reg-liveness-key");
    const own = extra.includes("--liveness-key") ? [] : ["--liveness-key", liveness];
    const code = await runRegistryMaintain(
      ["init", dir, "--key", key, "--github", ...own, ...extra],
      io,
      build,
    );
    return { dir, key, liveness, site: `${dir}-site`, code };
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
    initGithub,
  };
}
