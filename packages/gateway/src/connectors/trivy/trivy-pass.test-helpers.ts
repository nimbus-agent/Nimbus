// Fakes for the Trivy pass tests: a runner that answers scripted scan results through its session
// (and refuses a top-level call made inside `exclusive`, as the real one does), a temp workspace of
// repositories, and a whole-database text dump for the "no PLANT- anywhere" assertions.
import type { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NimbusFilesystemRootToml } from "../../config/filesystem-toml.ts";
import { escapeIdentifier } from "../../db/write.ts";
import {
  TRIVY_NESTED_CALL_ERROR,
  type TrivyDbUpdateResult,
  type TrivyRunner,
  type TrivyScanResult,
  type TrivySession,
} from "../lazy-mesh/trivy-runner.ts";

export interface FakeRunner extends Pick<TrivyRunner, "exclusive" | "isStopping" | "abortPass"> {
  readonly scanned: string[];
  database: TrivyDbUpdateResult;
  scripts: Map<string, TrivyScanResult>;
  /** Called after each scan; `stop()` flips `isStopping` as `killAll` would. */
  afterScan?: (repo: string, stop: () => void) => void;
}

export function fakeRunner(): FakeRunner {
  let stopping = false;
  // As the real runner: an abort marks every pass already running or queued, never a later one.
  let abortEpoch = 0;
  const runner: FakeRunner = {
    scanned: [],
    database: { outcome: "not_due", databaseReady: true },
    scripts: new Map(),
    isStopping: () => stopping,
    abortPass: () => {
      abortEpoch += 1;
      return Promise.resolve();
    },
    exclusive: async <T>(fn: (s: TrivySession) => Promise<T>): Promise<T> => {
      const epoch = abortEpoch;
      const session: TrivySession = {
        isAborted: () => abortEpoch !== epoch,
        updateDatabase: () => Promise.resolve(runner.database),
        scan: (repo) => {
          runner.scanned.push(repo);
          const result = runner.scripts.get(repo) ?? { ok: false, reason: "no script" };
          runner.afterScan?.(repo, () => {
            stopping = true;
          });
          return Promise.resolve(result);
        },
      };
      return fn(session);
    },
  };
  return runner;
}

/** The runner's own top-level methods, which the real runner refuses inside `exclusive`. */
export function nestedCallRefusingRunner(inner: FakeRunner): TrivyRunner {
  return {
    ...inner,
    updateDatabase: () => Promise.reject(new Error(TRIVY_NESTED_CALL_ERROR)),
    scan: () => Promise.reject(new Error(TRIVY_NESTED_CALL_ERROR)),
    killAll: () => Promise.resolve(),
    abortPass: () => inner.abortPass(),
  };
}

export interface Workspace {
  readonly base: string;
  readonly ws: string;
  repo(name: string): string;
  root(path: string, exclude?: string[]): NimbusFilesystemRootToml;
  cleanup(): void;
}

export function workspace(): Workspace {
  const base = mkdtempSync(join(tmpdir(), "nimbus-trivy-pass-"));
  const ws = join(base, "ws");
  mkdirSync(ws, { recursive: true });
  return {
    base,
    ws,
    repo(name) {
      const dir = join(ws, name);
      mkdirSync(join(dir, ".git"), { recursive: true });
      return dir;
    },
    root: (path, exclude = []) => ({
      path,
      gitAware: true,
      codeIndex: false,
      dependencyGraph: false,
      mediaIndex: false,
      exclude,
    }),
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

/** Every row of every ordinary table, as text (FTS shadow and virtual tables included where readable). */
export function dumpDatabase(db: Database): string {
  const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
    name: string;
  }[];
  const parts: string[] = [];
  for (const { name } of tables) {
    try {
      const rows = db.query(`SELECT * FROM ${escapeIdentifier(name)}`).all();
      parts.push(
        JSON.stringify(rows, (_k, v: unknown) =>
          v instanceof Uint8Array ? Buffer.from(v).toString("latin1") : v,
        ),
      );
    } catch {
      // a virtual table whose module is not loaded here
    }
  }
  return parts.join("\n");
}

export function itemRows(db: Database): {
  external_id: string;
  title: string;
  body: string | null;
  body_preview: string | null;
  metadata: string;
}[] {
  return db
    .query(
      "SELECT external_id, title, body, body_preview, metadata FROM item WHERE service = 'trivy' AND type = 'finding' ORDER BY external_id",
    )
    .all() as {
    external_id: string;
    title: string;
    body: string | null;
    body_preview: string | null;
    metadata: string;
  }[];
}

export function repoPathsOf(db: Database): string[] {
  return [
    ...new Set(
      itemRows(db).map((r) => (JSON.parse(r.metadata) as { repo_path: string }).repo_path),
    ),
  ].sort((a, b) => a.localeCompare(b));
}
