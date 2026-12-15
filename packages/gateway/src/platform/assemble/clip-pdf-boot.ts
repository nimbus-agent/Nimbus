// `POST /v1/clips/pdf` (I65): the gateway's ONE PDF clip service and its sandboxed extractor. One
// service per gateway, because the "one PDF clip at a time" slot lives in the instance. The
// service is built without `env`, `lookup` or `fetch`, so it runs on the process environment (a
// proxy there is seen and refused), the system resolver and the global `fetch` — this boot path
// has no parameter through which a double could reach them.
import type { Database } from "bun:sqlite";
import type { Logger } from "pino";
import { createClipPdfService } from "../../clips/pdf/clip-pdf-service.ts";
import { createPdfExtractRunner } from "../../clips/pdf/pdf-extract-runner.ts";
import { resolveRuntimeById } from "../../exec/exec-runtimes.ts";
import type { PlatformPaths } from "../paths.ts";
import type { SandboxRunner } from "../sandbox/sandbox-runner.ts";
import type { HttpSidecarOpts } from "./http-sidecar.ts";

export function bootClipPdf(args: {
  readonly db: Database;
  readonly paths: PlatformPaths;
  readonly sandboxRunner: SandboxRunner | undefined;
  readonly httpSidecarOpts: HttpSidecarOpts;
  readonly sidecarStops: Array<() => void>;
  readonly syncLogger: Pick<Logger, "warn">;
}): void {
  const { db, paths, sandboxRunner, httpSidecarOpts, sidecarStops, syncLogger } = args;
  // A demo-rooted gateway reaches nothing outside its sandbox (I41): the route stays a plain 404.
  if (paths.demo === true) return;
  const runner = createPdfExtractRunner({
    sandbox: sandboxRunner,
    paths,
    runtimeReadPaths: () => resolveRuntimeById("bun").requiredReadPaths(),
  });
  httpSidecarOpts.clipPdf = createClipPdfService({
    db,
    configDir: paths.configDir,
    extractor: runner,
    warn: (m) => syncLogger.warn(m),
  });
  sidecarStops.push(() => void runner.killAll());
}
