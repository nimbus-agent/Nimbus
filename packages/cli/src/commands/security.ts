import type { IPCClient } from "../ipc-client/index.ts";
import { declareCliClientKind } from "../lib/declare-client-kind.ts";
import { gatewayNotRunningMessage } from "../lib/gateway-not-running.ts";
import { readGatewayState } from "../lib/gateway-process.ts";
import { ProvingIpcClient } from "../lib/ipc-proof/proving-ipc-client.ts";
import { getCliPlatformPaths } from "../paths.ts";
import {
  parseSecurityBriefArgs,
  runSecurityBrief,
  type SecurityBriefArgs,
} from "./security-brief.ts";
import { runSecurityRespondCommand } from "./security-respond.ts";
import { runSecurityTriageCommand } from "./security-triage.ts";

export interface SecurityArgs {
  readonly subcommand: "scan" | "help" | "triage" | "respond" | "brief";
  readonly json: boolean;
  readonly failOnFinding: boolean;
  readonly extended: boolean;
  readonly service?: string;
  /** The `nimbus security <target>` brief form (any first word that is not a subcommand). */
  readonly brief?: SecurityBriefArgs;
  /** The words after `triage`, parsed by `security-triage.ts`. */
  readonly triage?: readonly string[];
  /** The words after `respond`, parsed by `security-respond.ts`. */
  readonly respond?: readonly string[];
}

// `scan`, `help`, `triage` and `respond` are reserved first words; a repository with one of those names is
// reached with `--repo`.

export function parseSecurityArgs(args: string[]): SecurityArgs {
  const sub = args[0];
  const none = { json: false, failOnFinding: false, extended: false };
  if (sub === "help" || sub === "--help" || sub === "-h") {
    return { subcommand: "help", ...none };
  }
  if (sub === "triage") return { subcommand: "triage", ...none, triage: args.slice(1) };
  if (sub === "respond") return { subcommand: "respond", ...none, respond: args.slice(1) };
  if (sub !== "scan") {
    const brief = parseSecurityBriefArgs(args);
    return { subcommand: "brief", json: brief.json, failOnFinding: false, extended: false, brief };
  }
  let json = false;
  let failOnFinding = false;
  let extended = false;
  let service: string | undefined;
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") json = true;
    else if (a === "--fail-on-finding") failOnFinding = true;
    else if (a === "--extended") extended = true;
    else if (a === "--service") {
      service = args[i + 1];
      i += 1;
    }
  }
  const base = { subcommand: "scan" as const, json, failOnFinding, extended };
  return service === undefined ? base : { ...base, service };
}

export interface FindingBlame {
  readonly commit_sha: string;
  readonly author_name: string | null;
  readonly author_email: string | null;
  readonly author_time_ms: number | null;
}

interface SecurityFinding {
  readonly item_id: string;
  readonly service: string;
  readonly type: string;
  readonly title: string;
  readonly pattern_name: string;
  readonly pattern_category: "api_key" | "private_key" | "token";
  readonly match_redacted: string;
  readonly match_offset: number;
  readonly context_snippet: string;
  readonly modified_at_ms: number;
  readonly url: string | null;
  readonly fingerprint?: string;
  readonly external_id?: string;
  readonly blame?: FindingBlame | null;
}

interface SkippedConnector {
  readonly service: string;
  readonly depth: "metadata_only";
}

export interface SecurityScanResult {
  readonly scanned_at_ms: number;
  readonly items_scanned: number;
  readonly items_skipped_depth: number;
  readonly findings_count: number;
  readonly muted_count?: number;
  readonly findings: readonly SecurityFinding[];
  readonly skipped_connectors: readonly SkippedConnector[];
  /** True when the scan was cancelled: the counts and findings cover only what it reached. */
  readonly cancelled?: boolean;
  /** The folder the scan was scoped to, when it was. */
  readonly root?: string;
}

function isSecurityScanResult(value: unknown): value is SecurityScanResult {
  if (value === null || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v["scanned_at_ms"] === "number" &&
    typeof v["items_scanned"] === "number" &&
    typeof v["items_skipped_depth"] === "number" &&
    typeof v["findings_count"] === "number" &&
    Array.isArray(v["findings"]) &&
    Array.isArray(v["skipped_connectors"])
  );
}

export interface RenderOptions {
  readonly tty: boolean;
  readonly noColor: boolean;
}

function formatIso(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Exit 1 when --fail-on-finding is set and at least one (non-muted) finding remains; exit 2 when the
 * scan was cancelled, since it covered only part of the index and must never pass a CI gate as clean.
 */
export function decideExitCode(
  findingsCount: number,
  failOnFinding: boolean,
  cancelled = false,
): number {
  if (cancelled) return 2;
  return failOnFinding && findingsCount > 0 ? 1 : 0;
}

interface Paint {
  readonly yellow: (s: string) => string;
  readonly red: (s: string) => string;
  readonly dim: (s: string) => string;
}

function paintFor(options: RenderOptions): Paint {
  const useColor = options.tty && !options.noColor;
  const wrap =
    (code: number) =>
    (s: string): string =>
      useColor ? `\x1b[${String(code)}m${s}\x1b[0m` : s;
  return { yellow: wrap(33), red: wrap(31), dim: wrap(2) };
}

/** What the scan covered: its counts, its scope, and everything it did not look at or left out. */
function coverageLines(result: SecurityScanResult, paint: Paint): string[] {
  const lines = [
    "Nimbus security scan",
    `Scanned ${String(result.items_scanned)} items, ${String(result.findings_count)} findings.`,
  ];
  if (result.root !== undefined) lines.push(`Scoped to ${result.root}.`);
  if (result.cancelled === true) {
    lines.push(
      paint.yellow(
        "The scan was cancelled: these counts and findings cover only the items it reached.",
      ),
    );
  }
  const muted = result.muted_count ?? 0;
  if (muted > 0) {
    lines.push(paint.dim(`${String(muted)} finding(s) muted by [security.allowlist].`));
  }
  if (result.items_skipped_depth > 0) {
    const skipped = result.skipped_connectors.map((s) => s.service).join(", ");
    lines.push(
      paint.yellow(
        `Skipped ${String(result.items_skipped_depth)} items from connectors at metadata_only depth: ${skipped}.`,
      ),
    );
  }
  lines.push("");
  return lines;
}

/** One finding's row, then who introduced it and how to mute it, when known. */
function findingLines(f: SecurityFinding, paint: Paint): string[] {
  const date = formatIso(f.modified_at_ms);
  const lines = [
    `  ${f.item_id.padEnd(40)}  ${paint.red(f.pattern_name.padEnd(24))}  ${f.match_redacted.padEnd(14)}  ${date}`,
  ];
  if (f.blame != null) {
    const who = f.blame.author_email ?? f.blame.author_name ?? "unknown";
    const when = f.blame.author_time_ms == null ? "?" : formatIso(f.blame.author_time_ms);
    lines.push(
      paint.dim(`      introduced by ${who} @ ${when} (${f.blame.commit_sha.slice(0, 12)})`),
    );
  }
  if (f.fingerprint !== undefined) {
    lines.push(
      paint.dim(`      fingerprint: ${f.fingerprint}  (add to [[security.allowlist]] to mute)`),
    );
  }
  return lines;
}

/** A finding in code with no blame: the filesystem sync that attributes it has not run. */
function lacksBlame(f: SecurityFinding): boolean {
  return f.blame == null && f.type === "code_symbol";
}

export function formatScanPretty(result: SecurityScanResult, options: RenderOptions): string {
  const paint = paintFor(options);
  const lines = coverageLines(result, paint);

  if (result.findings_count === 0) {
    lines.push(
      result.cancelled === true
        ? "0 findings in the items scanned before the cancel."
        : "0 findings. Index appears clean for the v1 pattern set.",
    );
    return lines.join("\n");
  }

  lines.push(
    "Findings:",
    ...result.findings.flatMap((f) => findingLines(f, paint)),
    "",
    `${String(result.findings_count)} findings. Review the locations above and rotate credentials if real.`,
  );
  if (result.findings.some(lacksBlame)) {
    lines.push(
      paint.dim("Tip: run `nimbus connector sync filesystem` to populate git-blame attribution."),
    );
  }
  return lines.join("\n");
}

export function helpText(): string {
  return [
    "nimbus security — ranked scanner findings, and a local credential-hygiene scan",
    "",
    "Usage:",
    "  nimbus security [<target>] [options]   Ranked open findings of a service, repo or team",
    "  nimbus security scan [options]         Scan already-indexed content for likely secrets",
    "  nimbus security triage <finding> <verb> Triage one finding in its scanner, after your approval",
    "  nimbus security respond <change> <id>  Suspend an Okta account, or resolve or close a FireHydrant",
    "                                         incident, after your approval",
    "",
    "<target> is a service id, else a repository (github:owner/name or owner/name).",
    "A repository named scan, help, triage or respond is reached with --repo.",
    "",
    "Brief options (nimbus security [<target>]):",
    "  --service <id>        A declared service id (scan --service takes a connector id instead)",
    "  --repo <repo>         A repository",
    "  --team <owner>        The repositories of the services an owner owns",
    "  --severity <level>    critical | high | medium | low | info (default: info)",
    "  --limit <n>           Findings per section, 1..100 (default: 20)",
    "  --include-suppressed  Also rank suppressed findings",
    "  --json                Print the structured findings",
    "",
    "Scan options (nimbus security scan):",
    "  --json                Emit the raw JSON result",
    "  --service <name>      Scan only the named connector's items",
    "  --fail-on-finding     Exit 1 if a non-muted finding remains (for CI)",
    "  --extended            Also run the low-confidence pattern tier",
    "                        WARNING: --extended with --fail-on-finding in CI needs a",
    "                        well-maintained [security.allowlist] to avoid flaky builds.",
    "",
    "The brief and scan are read-only; scan skips (and reports) metadata_only connectors and never",
    "emits a full secret value. triage writes one status to Semgrep, SonarQube or GitGuardian, only on",
    "your yes at the prompt (see: nimbus security triage).",
  ].join("\n");
}

function streamScan(
  client: IPCClient,
  params: Record<string, unknown>,
  isJson: boolean,
): Promise<SecurityScanResult> {
  return new Promise<SecurityScanResult>((resolve, reject) => {
    let jobId: string | undefined;
    // A gateway before 2026-12-22 ran the scan synchronously inside `security.scan`, so its progress
    // and its `scanDone` reached the wire BEFORE the response that names the job. An event seen
    // before `jobId` is known is held and replayed once it is: dropping it would leave this promise
    // unresolved forever (the race `lib/stream-job.ts`'s `streamJob` documents for its own jobs).
    const early: Array<() => void> = [];
    const whenJobKnown = (handle: () => void): void => {
      if (jobId === undefined) early.push(handle);
      else handle();
    };
    client.onNotification("security.scanProgress", (n: unknown) =>
      whenJobKnown(() => {
        const p = n as { jobId: string; scanned: number; total: number };
        if (p.jobId !== jobId) return;
        if (!isJson) process.stderr.write(`scanning ${String(p.scanned)}/${String(p.total)}\r`);
      }),
    );
    client.onNotification("security.scanDone", (n: unknown) =>
      whenJobKnown(() => {
        const p = n as Record<string, unknown>;
        if (p["jobId"] !== jobId) return;
        if (!isSecurityScanResult(p)) {
          reject(new Error("Malformed security.scanDone payload"));
          return;
        }
        resolve(p);
      }),
    );
    client.onNotification("security.scanError", (n: unknown) =>
      whenJobKnown(() => {
        const p = n as { jobId: string; message: string };
        if (p.jobId !== jobId) return;
        reject(new Error(p.message));
      }),
    );
    client
      .call<{ jobId: string }>("security.scan", params)
      .then((r) => {
        jobId = r.jobId;
        for (const handle of early.splice(0)) handle();
      })
      .catch(reject);
  });
}

/** Testability seam (no `mock.module`): the brief arm's runner. */
export type RunSecurityDeps = {
  runBrief: typeof runSecurityBrief;
  runTriage?: typeof runSecurityTriageCommand;
};

const DEFAULT_RUN_SECURITY_DEPS: RunSecurityDeps = { runBrief: runSecurityBrief };

function writeScanOutput(r: SecurityScanResult, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
    return;
  }
  const noColor = process.env["NO_COLOR"] !== undefined && process.env["NO_COLOR"] !== "";
  const tty = process.stdout.isTTY === true;
  process.stdout.write(`${formatScanPretty(r, { tty, noColor })}\n`);
}

async function runSecurityScan(parsed: SecurityArgs): Promise<void> {
  const paths = getCliPlatformPaths();
  const state = await readGatewayState(paths);
  if (state === undefined) {
    process.stderr.write(`${gatewayNotRunningMessage(paths.demo === true)}\n`);
    process.exit(1);
  }
  const client = new ProvingIpcClient(state.socketPath);
  await client.connect();
  let result: SecurityScanResult | undefined;
  try {
    // The scan is served only to the owner's own surfaces, on a connection that declared its kind.
    await declareCliClientKind(client);
    const params: Record<string, unknown> = {};
    if (parsed.service !== undefined) params["service"] = parsed.service;
    if (parsed.extended) params["extended"] = true;
    const r = await streamScan(client, params, parsed.json);
    result = r;
    writeScanOutput(r, parsed.json);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  } finally {
    await client.disconnect().catch(() => {});
  }
  // Outside the try so the CI exit code is never swallowed by the catch.
  if (result === undefined) return;
  const code = decideExitCode(
    result.findings_count,
    parsed.failOnFinding,
    result.cancelled === true,
  );
  if (code !== 0) process.exit(code);
}

export async function runSecurity(
  args: string[],
  deps: RunSecurityDeps = DEFAULT_RUN_SECURITY_DEPS,
): Promise<void> {
  let parsed: SecurityArgs;
  try {
    parsed = parseSecurityArgs(args);
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }

  if (parsed.subcommand === "help") {
    process.stdout.write(`${helpText()}\n`);
    return;
  }
  if (parsed.subcommand === "respond") {
    process.exit(await runSecurityRespondCommand(parsed.respond ?? []));
  }
  if (parsed.subcommand === "triage") {
    const code = await (deps.runTriage ?? runSecurityTriageCommand)(parsed.triage ?? []);
    if (code !== 0) process.exit(code);
    return;
  }
  if (parsed.subcommand === "brief") {
    if (parsed.brief !== undefined) await deps.runBrief(parsed.brief);
    return;
  }

  await runSecurityScan(parsed);
}
