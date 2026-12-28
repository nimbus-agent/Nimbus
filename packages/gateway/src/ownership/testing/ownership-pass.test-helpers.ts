import type { Database } from "bun:sqlite";
import { DEFAULT_NIMBUS_OWNERSHIP_TOML } from "../../config/nimbus-toml.ts";
import type { runOwnershipPass } from "../ownership-pass.ts";

const DAY = 86_400_000;
export const NOW = 1_800_000_000_000;
export const ROOT = "/repo/alpha";

export function seedLine(
  d: Database,
  file: string,
  lineNo: number,
  email: string,
  name: string,
  ageDays: number,
): void {
  d.run(
    `INSERT INTO git_blame_line
       (repo_root, file_path, line_no, commit_sha, author_name, author_email, author_time_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ["/repo/alpha", file, lineNo, `sha${String(lineNo)}`, name, email, NOW - ageDays * DAY],
  );
}

export const noRemote: typeof Bun.spawn = (() => {
  throw new Error("git unavailable");
}) as unknown as typeof Bun.spawn;

export function fakeSpawn(remotes: string, url: string): typeof Bun.spawn {
  return ((cmd: string[]) => {
    const isGetUrl = cmd.includes("get-url");
    const body = isGetUrl ? url : remotes;
    return {
      exited: Promise.resolve(0),
      stdout: new Response(body).body,
    };
  }) as unknown as typeof Bun.spawn;
}

export function baseOpts(over: Partial<Parameters<typeof runOwnershipPass>[1]> = {}) {
  return {
    nowMs: NOW,
    roots: [ROOT],
    config: { ...DEFAULT_NIMBUS_OWNERSHIP_TOML, ignoreGlobs: [] },
    serviceRepoUrns: new Map<string, readonly string[]>(),
    spawn: noRemote,
    ...over,
  };
}
