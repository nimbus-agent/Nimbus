// The one-shot, sandboxed `__nimbus-pdf-extract` child behind a PDF clip (spec § Extraction). The
// shape of `connectors/lazy-mesh/iac-cost-runner.ts`: a per-run policy (`clip-pdf.<runId>`, no
// network, no writes, the runtime's own read paths), an empty per-run `cwd` removed on every path,
// a credential-free env (I1), the PDF on stdin, and the output bounded in time and size. A gateway
// that cannot confine the child refuses (`extract_unavailable`) rather than run it unconfined —
// including a dev-tree gateway, whose role entry (`bun <repo>/…/index.ts`) and `unpdf` in
// `node_modules` the confined child cannot load.
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { extensionProcessEnv } from "../../extensions/spawn-env.ts";
import { bodyCapForItemType } from "../../index/body-caps.ts";
import type { PlatformPaths } from "../../platform/paths.ts";
import {
  DEFAULT_RUNTIME_LAYOUT,
  isCompiledBinary,
  type RuntimeLayout,
  selfSpawn,
} from "../../platform/runtime-layout.ts";
import { type Bounds, collect } from "../../platform/sandbox/bounded-collect.ts";
import type { SandboxPolicy } from "../../platform/sandbox/sandbox-policy.ts";
import type { SandboxRunner } from "../../platform/sandbox/sandbox-runner.ts";
import { rmDirWithRetry } from "../../util/rm-dir-with-retry.ts";
import { type PdfExtractOutcome, parseExtractReply } from "./pdf-extract-reply.ts";

export const PDF_MAX_PAGES = 500;
/** Twice the stored web-clip body, so the clip has text left once it is cut to that cap. */
export const PDF_CHAR_BUDGET = bodyCapForItemType("nimbus", "web_clip") * 2;

const POLICY_PREFIX = "clip-pdf.";
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_KILL_GRACE_MS = 3_000;
const DEFAULT_MAX_STDOUT_BYTES = 512 * 1024;
const NOT_COMPILED = "PDF extraction runs only in the compiled gateway binary";

export interface PdfExtractRunnerDeps {
  readonly sandbox: SandboxRunner | undefined;
  readonly paths: Pick<PlatformPaths, "sandboxDir">;
  readonly runtimeReadPaths: () => readonly string[];
  readonly layout?: RuntimeLayout;
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly maxStdoutBytes?: number;
}

export interface PdfExtractRunner {
  /** `null` when a PDF can be extracted here; otherwise why not (the route's `503` reason). */
  canConfine(): string | null;
  extract(bytes: Uint8Array): Promise<PdfExtractOutcome>;
  /** Kills every live child and refuses later runs (gateway shutdown). */
  killAll(): Promise<void>;
}

const UNAVAILABLE: PdfExtractOutcome = { ok: false, error: "extract_unavailable" };
const FAILED: PdfExtractOutcome = { ok: false, error: "extract_failed" };

function removeRunDir(dir: string): void {
  try {
    rmDirWithRetry(dir, { attempts: 5, delayMs: 50 });
  } catch {
    // a Windows grant-release race can hold it; what is left is one empty directory, no data
    // (the child writes nothing), so it is not swept
  }
}

export function createPdfExtractRunner(deps: PdfExtractRunnerDeps): PdfExtractRunner {
  const layout = deps.layout ?? DEFAULT_RUNTIME_LAYOUT;
  const bounds: Bounds = {
    timeoutMs: deps.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    killGraceMs: deps.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
    maxStdoutBytes: deps.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES,
  };
  const runRoot = join(dirname(deps.paths.sandboxDir), "clip-pdf-runs");
  const live = new Set<ChildProcess>();
  const inflight = new Set<Promise<PdfExtractOutcome>>();
  let stopping = false;

  const policyFor = (runId: string): SandboxPolicy => ({
    id: `${POLICY_PREFIX}${runId}`,
    permissions: {
      network: [],
      filesystem: { read: [...deps.runtimeReadPaths()], write: [] },
    },
  });

  const refusal = (policy: SandboxPolicy): string | null => {
    if (!isCompiledBinary(layout)) return NOT_COMPILED;
    if (deps.sandbox === undefined) return "no sandbox runner";
    return deps.sandbox.canConfine(policy);
  };

  const spawnAndCollect = async (
    sandbox: SandboxRunner,
    policy: SandboxPolicy,
    cwd: string,
    bytes: Uint8Array,
  ): Promise<PdfExtractOutcome> => {
    const { command, args } = selfSpawn(
      "pdf",
      ["--max-pages", String(PDF_MAX_PAGES), "--max-chars", String(PDF_CHAR_BUDGET)],
      layout,
    );
    const child = sandbox.spawn(command, args, {
      env: extensionProcessEnv({}),
      policy,
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      // `clip-pdf.<runId>` is new on every run, so releasing its grants is safe.
      releaseGrantsOnExit: true,
    });
    live.add(child);
    try {
      const outcome = collect(child, bounds);
      // A child that dies before reading everything closes the pipe; that is its exit, not ours.
      child.stdin?.on("error", () => {});
      child.stdin?.write(bytes);
      child.stdin?.end();
      const o = await outcome;
      if (o.failure !== undefined || o.code !== 0) return FAILED;
      return parseExtractReply(o.stdout, PDF_CHAR_BUDGET);
    } finally {
      live.delete(child);
    }
  };

  const extractOnce = async (bytes: Uint8Array): Promise<PdfExtractOutcome> => {
    if (stopping) return UNAVAILABLE;
    const runId = randomBytes(8).toString("hex");
    const policy = policyFor(runId);
    const sandbox = deps.sandbox;
    if (refusal(policy) !== null || sandbox === undefined) return UNAVAILABLE;
    const cwd = join(runRoot, runId);
    try {
      mkdirSync(cwd, { recursive: true });
      return await spawnAndCollect(sandbox, policy, cwd, bytes);
    } catch {
      return FAILED;
    } finally {
      removeRunDir(cwd);
    }
  };

  return {
    canConfine: () => refusal(policyFor("check")),
    extract: (bytes) => {
      const p = extractOnce(bytes);
      inflight.add(p);
      void p.finally(() => inflight.delete(p));
      return p;
    },
    killAll: async () => {
      stopping = true;
      for (const child of live) child.kill("SIGKILL");
      await Promise.allSettled(inflight);
    },
  };
}
