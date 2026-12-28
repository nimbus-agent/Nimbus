import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { load as loadSqliteVec } from "sqlite-vec";
import { scrubbedPino } from "../platform/gateway-log-file.ts";
import { sidecarSearchDirs } from "../platform/sidecar-dirs.ts";
import { ensureFullSqlite, sidecarFilename } from "../platform/sqlite-runtime.ts";
import { healVecTables } from "./vec-tables-heal.ts";

/**
 * Re-exported, not redefined. Both are per-OS filename logic, so they belong in the PAL — and
 * `platform/sqlite-runtime.ts` needs them for its own extension-load probe, which cannot import
 * this module without creating a cycle. Every existing importer (this module's tests, the
 * packaging scripts' prose) keeps working unchanged. (`sidecarFilename` is ALSO imported above,
 * for this module's own sidecar lookup.)
 */
export { sidecarFilename, sidecarPath } from "../platform/sqlite-runtime.ts";

const log = scrubbedPino({
  name: "sqlite-vec-load",
  level: process.env["NIMBUS_LOG_LEVEL"] ?? "info",
});

/**
 * Why sqlite-vec is not loaded, after BOTH load paths have been tried.
 *
 * Recorded rather than only logged so `diag.snapshot` — and therefore `nimbus doctor` — can
 * answer the question without the user having to re-run the gateway at `NIMBUS_LOG_LEVEL=debug`.
 */
export interface VecLoadFailure {
  /** Message from the upstream `sqlite-vec` package's own `load()`. */
  readonly upstreamError: string;
  /** Where the packaged sidecar was loaded from, or, when absent, every searched path (`, `-joined). */
  readonly sidecarPath: string;
  /** Why the sidecar did not load — a thrown message, or that the file is absent. */
  readonly sidecarError: string;
  /** What the PAL did about a full SQLite build on this host (macOS is the interesting case). */
  readonly sqliteRuntime: string;
}

let lastFailure: VecLoadFailure | undefined;

/**
 * The composed reason string already warned about, so a gateway that opens dozens of connections
 * emits ONE warning and not dozens. Keyed on the reason rather than a plain boolean: a genuinely
 * different failure later in the run is new information and still gets said out loud.
 */
let warnedReason: string | undefined;

/** How many times {@link warnVecUnavailable} has actually emitted a warning. Test-only reader. */
let warnCount = 0;

/** The most recent both-paths-failed reason, or undefined if vec has never failed to load. */
export function lastVecLoadFailure(): VecLoadFailure | undefined {
  return lastFailure;
}

/** Test-only: forget the recorded failure, the warn-once key and the emitted-warning count. */
export function resetVecLoadFailureForTest(): void {
  lastFailure = undefined;
  warnedReason = undefined;
  warnCount = 0;
}

/** Test-only: how many warnings have actually been emitted since the last reset. */
export function vecLoadWarnCountForTest(): number {
  return warnCount;
}

interface SidecarAttempt {
  readonly ok: boolean;
  readonly path: string;
  readonly error: string;
}

/** Try each directory in order; the first file that exists decides (loaded or its error). */
function attemptSidecar(db: Database, baseDirs: readonly string[]): SidecarAttempt {
  const name = sidecarFilename(process.platform);
  const paths = baseDirs.map((d) => join(d, name));
  const found = paths.find((p) => existsSync(p));
  if (found === undefined) {
    // Every searched location, in order, so the warning and `nimbus diagnose` show where vec0 was
    // looked for (an override folder, the executable's folder, a macOS Frameworks folder).
    const path = paths.length > 0 ? paths.join(", ") : name;
    log.debug({ sidecar: paths }, "sqlite-vec sidecar not found; semantic memory disabled");
    return { ok: false, path, error: "sidecar file not present" };
  }
  const path = found;
  try {
    db.loadExtension(path);
    log.debug({ via: "sidecar", sidecar: path }, "sqlite-vec loaded");
    return { ok: true, path, error: "" };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log.debug({ sidecar: path, err: msg }, "sqlite-vec sidecar load failed");
    return { ok: false, path, error: msg };
  }
}

/**
 * Say — once, at a level the default logger actually prints — that semantic search is off.
 *
 * BEFORE THIS, the only record of a vec load failure was `log.debug`, on a logger built at
 * `NIMBUS_LOG_LEVEL ?? "info"`. Debug is suppressed by default, so the sqlite-vec failure that
 * has affected every macOS install since the feature shipped (issue #1029) produced no output
 * at all: the product silently had no vector search, no hybrid ranking and no session-memory
 * recall, and the first person to see the underlying error saw it five weeks later.
 *
 * It fires only after BOTH paths have failed. Warning per attempt would put a line on every
 * healthy Linux and Windows run too, since the sidecar is only consulted when the upstream
 * package has already failed — and a warning that fires when nothing is wrong is one users learn
 * to filter out.
 */
function warnVecUnavailable(failure: VecLoadFailure): void {
  const reason =
    `${failure.upstreamError} | sidecar ${failure.sidecarPath}: ${failure.sidecarError} | ` +
    failure.sqliteRuntime;
  if (warnedReason === reason) {
    log.debug({ reason }, "sqlite-vec still unavailable");
    return;
  }
  warnedReason = reason;
  warnCount += 1;
  log.warn(
    {
      upstreamError: failure.upstreamError,
      sidecarPath: failure.sidecarPath,
      sidecarError: failure.sidecarError,
      sqliteRuntime: failure.sqliteRuntime,
    },
    "sqlite-vec could not be loaded — semantic search (vector search, hybrid ranking and " +
      "session-memory recall) is UNAVAILABLE for this run. Keyword search still works. " +
      "Run `nimbus doctor` for the remedy.",
  );
}

function defaultSidecarDirs(): string[] {
  return sidecarSearchDirs(process.execPath, process.env, process.platform);
}

export function tryLoadSqliteVec(db: Database): boolean {
  try {
    loadSqliteVec(db);
    log.debug({ via: "npm" }, "sqlite-vec loaded");
    return true;
  } catch (e) {
    const upstreamError = e instanceof Error ? e.message : String(e);
    log.debug({ err: upstreamError }, "upstream sqlite-vec load failed; trying sidecar");
    const sidecar = attemptSidecar(db, defaultSidecarDirs());
    if (sidecar.ok) {
      return true;
    }
    // `ensureFullSqlite()` is idempotent and every entry point has already called it, so this is
    // a read of what the PAL decided, not a late install. It is what turns "loadExtension failed"
    // into "…because this macOS host has no full SQLite build; run `brew install sqlite`".
    const failure: VecLoadFailure = {
      upstreamError,
      sidecarPath: sidecar.path,
      sidecarError: sidecar.error,
      sqliteRuntime: ensureFullSqlite().detail,
    };
    lastFailure = failure;
    warnVecUnavailable(failure);
    return false;
  }
}

export function loadSqliteVecOrThrow(db: Database): void {
  if (!tryLoadSqliteVec(db)) {
    throw new Error(
      "sqlite-vec could not be loaded. Embeddings require a supported platform (see sqlite-vec npm optionalDependencies).",
    );
  }
}

export function isVecLoaded(db: Database): boolean {
  try {
    db.query("SELECT vec_version()").get();
    return true;
  } catch {
    return false;
  }
}

/** Connections whose vec tables were verified present (or recreated), so the check runs once each. */
const vecTablesVerified = new WeakSet<Database>();

/**
 * True when sqlite-vec is loaded on `db`. Also self-heals the vec0 tables (once per connection):
 * a database migrated while sqlite-vec was unavailable never got them, so a loaded extension alone
 * does not mean semantic search can work. See `healVecTables`.
 */
export function ensureSqliteVecForConnection(db: Database, indexedUserVersion: number): boolean {
  if (indexedUserVersion < 6) {
    return true;
  }
  let loaded = true;
  try {
    db.query("SELECT vec_version()").get();
  } catch {
    loaded = tryLoadSqliteVec(db);
  }
  if (loaded && !vecTablesVerified.has(db)) {
    const outcome = healVecTables(db, indexedUserVersion);
    if (outcome.missing.length === 0) {
      vecTablesVerified.add(db);
    }
  }
  return loaded;
}

export function tryLoadFromSidecar(db: Database, baseDir?: string): boolean {
  return attemptSidecar(db, baseDir === undefined ? defaultSidecarDirs() : [baseDir]).ok;
}
