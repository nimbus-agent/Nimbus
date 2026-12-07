import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * `nimbus start` against an index written by a newer Nimbus: the gateway refuses (slice 3a) and the
 * CLI's LAST output line is the refusal, which the desktop banner shows. Every path is inside a
 * fresh temp root; the data dir is resolved in a child process run with that same isolated env, so
 * the test process (whose env is the real one) can never point at a real nimbus.db.
 */
const cliEntry = fileURLToPath(new URL("../../src/index.ts", import.meta.url));
const pathsModule = fileURLToPath(new URL("../../src/paths.ts", import.meta.url));

/** Selectors that would point the child at a real profile, config dir, socket or gateway binary. */
const SELECTOR_VARS = [
  "NIMBUS_DEMO",
  "NIMBUS_CONFIG_DIR",
  "NIMBUS_GATEWAY_SOCKET",
  "NIMBUS_PROFILE",
  "NIMBUS_GATEWAY_EXECUTABLE",
];

function isolatedEnv(root: string): Record<string, string> {
  const base: Record<string, string> = { ...(process.env as Record<string, string>) };
  for (const k of SELECTOR_VARS) delete base[k];
  return {
    ...base,
    TMPDIR: root,
    TEMP: root,
    TMP: root,
    LOCALAPPDATA: root,
    APPDATA: root,
    XDG_DATA_HOME: root,
    XDG_CONFIG_HOME: root,
    XDG_CACHE_HOME: join(root, ".cache"),
    XDG_RUNTIME_DIR: root,
    HOME: root,
    USERPROFILE: root,
    NIMBUS_QUIET: "1",
  };
}

/** Kills the pid an isolated `gateway.json` names, if the run left one behind. */
function killRecordedGateway(dataDir: string | undefined): void {
  if (dataDir === undefined) return;
  const statePath = join(dataDir, "gateway.json");
  if (!existsSync(statePath)) return;
  try {
    const pid = (JSON.parse(readFileSync(statePath, "utf8")) as { pid?: unknown }).pid;
    if (typeof pid === "number" && pid > 0 && pid !== process.pid) process.kill(pid);
  } catch {
    /* already gone, or unreadable: nothing left to kill */
  }
}

describe("nimbus start with a newer index", () => {
  test("exits 1 and ends with the refusal; the index is untouched", async () => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-start-newer-"));
    const env = isolatedEnv(root);
    let dataDir: string | undefined;
    try {
      const resolver = Bun.spawn({
        cmd: [
          process.execPath,
          "-e",
          `import(${JSON.stringify(pathsModule)}).then((m) => console.log(m.getCliPlatformPaths().dataDir));`,
        ],
        stdout: "pipe",
        stderr: "pipe",
        env,
      });
      const resolved = (await new Response(resolver.stdout).text()).trim();
      await resolver.exited;
      expect(resolved.startsWith(root)).toBe(true);
      dataDir = resolved;

      mkdirSync(resolved, { recursive: true });
      const dbPath = join(resolved, "nimbus.db");
      const seed = new Database(dbPath, { create: true });
      seed.run("PRAGMA user_version = 9999");
      seed.close();

      const proc = Bun.spawn({
        cmd: [process.execPath, "run", cliEntry, "start", "--no-wizard"],
        stdout: "pipe",
        stderr: "pipe",
        env,
      });
      const code = await proc.exited;
      const out = `${await new Response(proc.stdout).text()}\n${await new Response(proc.stderr).text()}`;
      expect(code).toBe(1);
      const lines = out.split(/\r?\n/).filter((l) => l.trim().length > 0);
      expect(lines.at(-1)).toMatch(
        /^ERR_INDEX_SCHEMA_NEWER: the Nimbus index uses schema V9999, but this Nimbus supports up to V\d+\. .*The index was not changed\.$/,
      );

      const check = new Database(dbPath, { readonly: true });
      const row = check.query("PRAGMA user_version").get() as { user_version: number };
      check.close();
      expect(row.user_version).toBe(9999);
    } finally {
      killRecordedGateway(dataDir);
      rmSync(root, { recursive: true, force: true });
    }
  }, 90_000);
});
