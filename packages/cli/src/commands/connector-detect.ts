import type { IPCClient } from "../ipc-client/index.ts";
import { readLine } from "../lib/read-line.ts";
import { INTERACTIVE_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import { withGatewayIpc } from "../lib/with-gateway-ipc.ts";
import type { CliPlatformPaths } from "../paths.ts";

type Source = "gh" | "aws" | "kubectl" | "gcloud";
const SOURCES: readonly Source[] = ["gh", "aws", "kubectl", "gcloud"];
const SERVICE_NAME: Readonly<Record<Source, string>> = {
  gh: "github",
  aws: "aws",
  kubectl: "kubernetes",
  gcloud: "gcp",
};

/** The gateway's `LocalAuthFinding`, restated for the IPC boundary (no source imports). */
export interface FindingWire {
  source: Source;
  status: string;
  reason?: string;
  alreadyConfigured: boolean;
  host?: string;
  accounts?: string[];
  activeAccount?: string | null;
  profiles?: string[];
  kubeconfig?: string;
  contexts?: string[];
  currentContext?: string | null;
  account?: string | null;
  project?: string | null;
}

export type AdoptParams = {
  source: Source;
  account?: string;
  profile?: string;
  context?: string;
  project?: string;
  /** gh only: the `hosts.yml` host (a GitHub Enterprise Server); omitted means github.com. */
  host?: string;
  replace: boolean;
};

export type AdoptOutcomeWire =
  | {
      ok: true;
      source: string;
      service: string;
      verified: "verified" | "unverified" | null;
      scopes: string[];
    }
  | { status: "rejected"; reason?: string };

export interface ConnectorDetectDeps {
  detect(sources: readonly string[] | undefined): Promise<FindingWire[]>;
  adopt(params: AdoptParams): Promise<AdoptOutcomeWire>;
  readonly interactive: boolean;
  ask(question: string): Promise<string>;
  log(line: string): void;
}

const USAGE =
  "Usage: nimbus connector detect [--json] [--source gh|aws|kubectl|gcloud]... [--replace] [--project <id>] [--host <gh host>]";

interface Opts {
  readonly json: boolean;
  readonly replace: boolean;
  readonly sources: readonly Source[] | undefined;
  readonly project: string | undefined;
  /** Restricts the gh walk to one `hosts.yml` host. */
  readonly host: string | undefined;
}

/** The value after a flag, normalised; a missing or empty one is a usage error. */
function flagValue(tail: readonly string[], i: number, normalise: (v: string) => string): string {
  const v = tail[i + 1];
  const out = v === undefined ? "" : normalise(v);
  if (out === "") throw new Error(USAGE);
  return out;
}

function parseOpts(tail: readonly string[]): Opts {
  let json = false;
  let replace = false;
  let project: string | undefined;
  let host: string | undefined;
  const sources: Source[] = [];
  for (let i = 0; i < tail.length; i++) {
    const a = tail[i];
    if (a === "--json") json = true;
    else if (a === "--replace") replace = true;
    else if (a === "--source") {
      const v = flagValue(tail, i, (x) => x);
      if (!(SOURCES as readonly string[]).includes(v)) throw new Error(USAGE);
      sources.push(v as Source);
      i += 1;
    } else if (a === "--project") {
      // Trimmed here for the same reason `readLine` trims the interactive answer (below) — a
      // whitespace-only value is not a project id, and the two paths must agree on what counts
      // as "empty" rather than one silently forwarding " " to the gateway.
      project = flagValue(tail, i, (x) => x.trim());
      i += 1;
    } else if (a === "--host") {
      host = flagValue(tail, i, (x) => x.trim().toLowerCase());
      i += 1;
    } else throw new Error(USAGE);
  }
  return { json, replace, sources: sources.length === 0 ? undefined : sources, project, host };
}

/**
 * The rendered "what" half of a finding's line — one arm per `Source`. A `switch` rather than a
 * ternary chain so a fifth source added to `Source` without its own case here fails
 * `bun run typecheck` (the `never` assignment in `default`) instead of silently falling through
 * to the last arm — which is exactly how a gcloud finding once rendered as `contexts:` before
 * `Source` included `"gcloud"` at all.
 */
function findingWhat(f: FindingWire): string {
  switch (f.source) {
    case "gh":
      return `${f.host ?? "github.com"}  ${(f.accounts ?? []).join(", ")}`.trimEnd();
    case "aws":
      return (f.profiles ?? []).length === 0 ? "" : `profiles: ${(f.profiles ?? []).join(", ")}`;
    case "kubectl":
      // With no context there is no finding to show: the reason names the file when one matters.
      // Printing the path here made a file that does not exist read as one that was found.
      return (f.contexts ?? []).length === 0
        ? ""
        : `${f.kubeconfig ?? ""}  contexts: ${(f.contexts ?? []).join(", ")}`;
    case "gcloud":
      return (f.account ?? "") === "" && (f.project ?? "") === ""
        ? ""
        : `${f.account ?? ""}  project: ${f.project ?? "(none)"}`;
    default: {
      const _exhaustive: never = f.source;
      return _exhaustive;
    }
  }
}

/**
 * The rendered "state" half of a finding's line: `available` (noting an already-configured
 * service, never a reason), or any other status spelled out, plus its reason when one exists.
 */
function findingState(f: FindingWire): string {
  if (f.status === "available") {
    return f.alreadyConfigured ? "available (already configured)" : "available";
  }
  const status = f.status.replaceAll("_", " ");
  return f.reason === undefined ? status : `${status} — ${f.reason}`;
}

function describeFinding(f: FindingWire): string {
  const what = findingWhat(f);
  const state = findingState(f);
  return what === ""
    ? `  ${f.source.padEnd(8)} ${state}`
    : `  ${f.source.padEnd(8)} ${what}  ·  ${state}`;
}

/**
 * Whether this finding's STATUS is one Nimbus can ever offer, ignoring `alreadyConfigured`/
 * `replace` — the one fact `adoptable()` and the "already configured" hint below must agree on.
 * They used to check this independently and drifted: `adoptable()` learned to offer gcloud's
 * `needs_project`, the hint did not, so a re-adopt-after-`gcloud config unset project` finding
 * was correctly withheld from the offer list but printed no explanation why. Shared here so the
 * two cannot drift again — same discipline as the gcloud project-id validator, `isGcpProjectId()`
 * (`local-auth-types.ts`), which lives once on the gateway side rather than as two copies that
 * could disagree.
 *
 * gcloud's `needs_project` counts as offerable — an active login with no default project just
 * needs the owner to name one. Scoped to gcloud specifically, mirroring the gateway's own
 * `usable()` carve-out (`adopt-local-auth.ts`) — `needs_project` has no meaning for gh/aws/kubectl.
 */
function isOfferableStatus(f: FindingWire): boolean {
  return f.status === "available" || (f.source === "gcloud" && f.status === "needs_project");
}

function adoptable(f: FindingWire, replace: boolean): boolean {
  return isOfferableStatus(f) && (replace || !f.alreadyConfigured);
}

/** Candidates for the numbered pick, and the one Enter chooses. gcloud never reaches this —
 * `chooseOne` handles it directly, before calling `choices()` — but the `"gcloud"` case still has
 * to be handled explicitly (not folded into `default`) for the exhaustiveness check below to mean
 * anything: without it, `default` would already be reachable today and the `never` assignment
 * would never catch a REAL new member. */
function choices(f: FindingWire): {
  key: "account" | "profile" | "context";
  items: string[];
  preselect: number;
} {
  switch (f.source) {
    case "gh": {
      const items = f.accounts ?? [];
      return {
        key: "account",
        items,
        preselect: Math.max(0, items.indexOf(f.activeAccount ?? "")),
      };
    }
    case "aws": {
      const items = f.profiles ?? [];
      return { key: "profile", items, preselect: Math.max(0, items.indexOf("default")) };
    }
    case "kubectl": {
      const items = f.contexts ?? [];
      return {
        key: "context",
        items,
        preselect: Math.max(0, items.indexOf(f.currentContext ?? "")),
      };
    }
    case "gcloud":
      throw new Error("choices() does not support gcloud — chooseOne handles it directly");
    default: {
      const _exhaustive: never = f.source;
      throw new Error(_exhaustive);
    }
  }
}

/** Interactive numbered pick; `undefined` = not a choice, `null` = skipped. */
async function pickFromList(
  f: FindingWire,
  c: ReturnType<typeof choices>,
  deps: ConnectorDetectDeps,
): Promise<string | null | undefined> {
  deps.log(`  ${f.source}: which ${c.key}?`);
  c.items.forEach((item, i) => {
    deps.log(`    ${String(i + 1)}) ${item}${i === c.preselect ? "  (default)" : ""}`);
  });
  const answer = await deps.ask(`  [Enter = ${String(c.preselect + 1)}, 0 = skip] `);
  if (answer === "0") return null;
  if (answer === "") return c.items[c.preselect];
  const n = Number(answer);
  const picked = Number.isInteger(n) && n >= 1 && n <= c.items.length ? c.items[n - 1] : undefined;
  if (picked === undefined) deps.log("  Not a choice — skipping.");
  return picked;
}

/** The generic numbered-pick path shared by gh/aws/kubectl. */
async function chooseFromList(
  f: FindingWire,
  deps: ConnectorDetectDeps,
): Promise<AdoptParams | null> {
  const c = choices(f);
  let chosen: string | null | undefined = c.items[c.preselect];
  if (c.items.length > 1) {
    chosen = await pickFromList(f, c, deps);
    if (chosen === null) return null;
  }
  if (chosen === undefined) return null;
  // `replace` is set by the caller from --replace — one source of truth. Built per key, not with a
  // computed property, which would widen the object past `AdoptParams`.
  switch (c.key) {
    case "account":
      // A GitHub Enterprise Server login names its host; github.com's request stays as it was.
      return {
        source: f.source,
        account: chosen,
        ...(f.source === "gh" && f.host !== undefined && f.host !== "github.com"
          ? { host: f.host }
          : {}),
        replace: false,
      };
    case "profile":
      return { source: f.source, profile: chosen, replace: false };
    case "context":
      return { source: f.source, context: chosen, replace: false };
    default: {
      const _exhaustive: never = c.key;
      return _exhaustive;
    }
  }
}

/**
 * The `Source`-level dispatch, itself exhaustive: a fifth source added without a case here (or in
 * `findingWhat`/`choices` above) fails `bun run typecheck`, not just a manual review.
 */
async function chooseOne(
  f: FindingWire,
  deps: ConnectorDetectDeps,
  opts: Opts,
): Promise<AdoptParams | null> {
  switch (f.source) {
    case "gcloud": {
      // Explicit flag wins over the detected default, matching the gateway
      // (`resolveTarget` in adopt-local-auth.ts: `req.project ?? f.project`) — an owner who
      // passes `--project` to override a wrong `gcloud config` default must not be silently
      // overridden right back by the very default they are overriding.
      const project =
        opts.project ??
        f.project ??
        (await deps.ask("  gcloud: which GCP project id? [Enter = skip] "));
      return project === "" ? null : { source: "gcloud", project, replace: false };
    }
    case "gh":
    case "aws":
    case "kubectl":
      return chooseFromList(f, deps);
    default: {
      const _exhaustive: never = f.source;
      return _exhaustive;
    }
  }
}

function referenceHint(p: AdoptParams): string {
  if (p.source === "aws") {
    return `  The aws CLI must be able to authenticate profile ${p.profile ?? ""} when Nimbus syncs — run \`aws sso login --profile ${p.profile ?? ""}\` if it uses SSO.`;
  }
  if (p.source === "gcloud") {
    return "  gcloud must be logged in as this account when Nimbus syncs — run `gcloud auth login` if the session expires.";
  }
  return `  kubectl must be able to reach context ${p.context ?? ""} when Nimbus syncs (refresh its login if it uses an exec plugin).`;
}

/** How far the gateway got in proving the adopted credential works, as the report words it. */
function verificationLabel(verified: "verified" | "unverified" | null): string {
  if (verified === "verified") return "verified";
  if (verified === "unverified") return "stored, NOT verified";
  return "stored";
}

function reportOutcome(p: AdoptParams, out: AdoptOutcomeWire, deps: ConnectorDetectDeps): void {
  if ("status" in out) {
    deps.log("  Skipped — not approved.");
    return;
  }
  const verified = verificationLabel(out.verified);
  deps.log(`  ✓ ${out.service} connected (${verified}).`);
  if (p.source === "gh") {
    if (p.host !== undefined) {
      deps.log(`  Instance: ${p.host} (one instance at a time: github.com is no longer synced).`);
    }
    deps.log(
      `  Token scopes: ${out.scopes.length === 0 ? "(not reported)" : out.scopes.join(", ")}`,
    );
  } else {
    deps.log(referenceHint(p));
  }
}

export function summarizeLocalLogins(findings: readonly FindingWire[]): string | null {
  const n = findings.filter((f) => adoptable(f, false)).length;
  if (n === 0) return null;
  return `Found ${String(n)} local login${n === 1 ? "" : "s"} Nimbus can reuse — run: nimbus connector detect`;
}

/**
 * An offerable login withheld only because its service is already configured gets a one-line
 * reason — otherwise it would vanish from the offer list with no explanation.
 */
function logAlreadyConfiguredHints(
  findings: readonly FindingWire[],
  replace: boolean,
  deps: ConnectorDetectDeps,
): void {
  for (const f of findings) {
    if (isOfferableStatus(f) && f.alreadyConfigured && !replace) {
      deps.log(
        `  ${SERVICE_NAME[f.source]} is already configured — pass --replace to overwrite it.`,
      );
    }
  }
}

/**
 * One finding: pick what to adopt, adopt it behind the gateway's consent prompt, report the
 * outcome. A skipped pick adopts nothing; a failed adopt is printed rather than thrown, so the
 * walk continues with the next finding.
 */
async function connectOne(f: FindingWire, deps: ConnectorDetectDeps, opts: Opts): Promise<void> {
  const params = await chooseOne(f, deps, opts);
  if (params === null) return;
  const withReplace = { ...params, replace: opts.replace };
  deps.log(`Connecting ${f.source} — approve the prompt to continue.`);
  try {
    reportOutcome(withReplace, await deps.adopt(withReplace), deps);
  } catch (e) {
    deps.log(`  ✗ ${e instanceof Error ? e.message : String(e)}`);
  }
}

export async function runConnectorDetect(
  tail: string[],
  deps: ConnectorDetectDeps = defaultConnectorDetectDeps(),
): Promise<void> {
  const opts = parseOpts(tail);
  const detected = await deps.detect(opts.sources);
  // `--host` narrows the gh logins to one `hosts.yml` host; other sources are untouched.
  const findings =
    opts.host === undefined
      ? detected
      : detected.filter((f) => f.source !== "gh" || (f.host ?? "github.com") === opts.host);
  if (opts.json) {
    deps.log(JSON.stringify(findings, null, 2));
    return;
  }
  deps.log("Local logins Nimbus can reuse:");
  for (const f of findings) deps.log(describeFinding(f));
  const offer = findings.filter((f) => adoptable(f, opts.replace));
  logAlreadyConfiguredHints(findings, opts.replace, deps);
  if (offer.length === 0) return;
  if (!deps.interactive) {
    deps.log("Run `nimbus connector detect` in a terminal to connect these.");
    return;
  }
  for (const f of offer) {
    await connectOne(f, deps, opts); // NOSONAR S9382: each finding prompts the owner (the pick, then the gateway's HITL consent) — prompts on one terminal must not interleave
  }
}

export function defaultConnectorDetectDeps(paths?: CliPlatformPaths): ConnectorDetectDeps {
  const ipcOpts = { requestTimeoutMs: INTERACTIVE_RPC_TIMEOUT_MS };
  return {
    detect: (sources) =>
      withGatewayIpc(
        (c: IPCClient) =>
          c.call<FindingWire[]>(
            "connector.detectLocalAuth",
            sources === undefined ? {} : { sources },
          ),
        paths,
        ipcOpts,
      ),
    // `consent: prompt` — the gateway's HITL prompt IS the one keypress; never auto-approve here.
    adopt: (params) =>
      withGatewayIpc(
        (c: IPCClient) => c.call<AdoptOutcomeWire>("connector.adoptLocalAuth", params),
        paths,
        { ...ipcOpts, consent: { kind: "prompt" } },
      ),
    interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
    ask: (q) => readLine(q),
    log: (l) => console.log(l),
  };
}
