/**
 * Phase 9 slice 5c-2: the built desktop app the S3 and S5 benches launch, and how they launch it.
 * The app prints its paint markers only under `NIMBUS_BENCH=1` (`packages/ui/src-tauri/src/bench_marks.rs`).
 */
import type { SpawnAndTimeOptions } from "../process-spawn-bench.ts";

/** The absolute path of a built `nimbus-desktop` executable to benchmark. */
export const DESKTOP_APP_ENV = "NIMBUS_BENCH_DESKTOP_APP";

export const DESKTOP_APP_UNSET_REASON = `set ${DESKTOP_APP_ENV} to a built desktop app (nimbus-desktop); quit any running Nimbus app first`;

export const DESKTOP_SAMPLES_PER_RUN = 5;
/** A cold webview start on a slow runner is several seconds; the gha ceiling for S3 is 7.5 s. */
export const DESKTOP_TIMEOUT_MS = 60_000;

/** The app path from `env`, or undefined when unset or blank. */
export function desktopAppPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const raw = env[DESKTOP_APP_ENV]?.trim();
  return raw === undefined || raw === "" ? undefined : raw;
}

export interface DesktopRunOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly spawn?: SpawnAndTimeOptions["spawn"];
  readonly samples?: number;
}

/** The app to launch; throws the stub reason when none is named (bench-cli stubs it first). */
export function requireDesktopApp(runOpts: DesktopRunOptions): string {
  const app = desktopAppPath(runOpts.env);
  if (app === undefined) throw new Error(DESKTOP_APP_UNSET_REASON);
  return app;
}
