import type { ExtensionProbeResult, FullSqliteDeps } from "../sqlite-runtime.ts";

/**
 * Every case here drives `installFullSqlite` through INJECTED deps rather than the host.
 *
 * That is deliberate and is the reason a Windows dev box and a Linux CI runner both exercise the
 * darwin branches: the defect this module fixes is a macOS one, and a test that could only run on
 * macOS would have told us nothing on the two legs that actually gate merges. `process.platform`
 * appears in exactly one place in the production module — the deps binding — so the logic under
 * test is pure over its arguments.
 *
 * "Inert off darwin" below is a claim about BEHAVIOUR, and carries one qualifier worth stating: the
 * module GRAPH grows everywhere. `sqlite-runtime.ts` has a top-level
 * `import { getLoadablePath } from "sqlite-vec"`, so that 1.6 KB of resolver JS is linked into every
 * platform's build and into both pre-bundled Worker entries, even though no line of it executes off
 * darwin. Measured cost in the place it matters — `dist/workers/query-guard-worker.js`, which is
 * embedded in the compiled binary — is single-digit KB; see the `writeStderr` note in the module for
 * why that budget is watched at all.
 */
type Calls = { warn: string[]; debug: string[]; set: string[]; probes: number };

/**
 * A stand-in for `process.execPath` inside a real install.
 *
 * POSIX-shaped on purpose and on every host: the candidate it produces is a macOS path, so a
 * Windows dev box must not be allowed to assert against a backslash-joined one. `bundledSqlitePath`
 * takes the platform for the same reason.
 */
export const EXEC = "/Applications/nimbus/bin/nimbus-gateway";

export function makeDeps(
  over: Partial<FullSqliteDeps> & {
    existing?: readonly string[];
    env?: FullSqliteDeps["env"];
    probe?: ExtensionProbeResult;
  },
): { deps: FullSqliteDeps; calls: Calls } {
  const calls: Calls = { warn: [], debug: [], set: [], probes: 0 };
  const existing = new Set(over.existing ?? []);
  const deps: FullSqliteDeps = {
    platform: over.platform ?? "darwin",
    env: over.env ?? ((): undefined => undefined),
    execPath: over.execPath ?? EXEC,
    exists: over.exists ?? ((p: string): boolean => existing.has(p)),
    setCustomSQLite:
      over.setCustomSQLite ??
      ((p: string): boolean => {
        calls.set.push(p);
        return true;
      }),
    probeExtensionLoad:
      over.probeExtensionLoad ??
      ((): ExtensionProbeResult => {
        calls.probes += 1;
        return over.probe ?? "works";
      }),
    warn: over.warn ?? ((_f, m): void => void calls.warn.push(m)),
    debug: over.debug ?? ((_f, m): void => void calls.debug.push(m)),
  };
  return { deps, calls };
}
