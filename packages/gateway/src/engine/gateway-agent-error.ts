import { AllRoutesFailedError, NoLlmProviderError } from "../llm/provider-error.ts";
import { describeNoRoute, describeSkippedRoutes, localRouteFixes } from "../llm/route-failover.ts";

export type AgentUnavailableReason =
  | "no_api_key"
  | "invalid_api_key"
  | "insufficient_quota"
  | "rate_limited"
  | "model_not_found"
  | "provider_error"
  | "network_error"
  // The owner set `[llm] enforce_air_gap = true`. Distinct from `no_api_key`: a key may well be
  // configured and reachable — we refuse to use it. Callers that degrade to a local answer treat
  // this the same as a missing key, which is why it is a reason and not a thrown TypeError.
  | "air_gap"
  // Routes exist but none could answer (a local daemon down, a key missing). `detail` names each
  // provider (`describeNoRoute`), so the owner is not pointed at "your network".
  | "no_route"
  | "unknown";

/**
 * A vendor that can appear in a user-facing agent error.
 *
 * Kept in step with `REMOTE_VENDOR_IDS` (`platform/assemble.ts`). Slice 2b added `gemini` and
 * `xai` as registrable vendors but not here, so their failures rendered as the generic "the LLM
 * provider" — and on a Gemini-only install a classifier 401 read as an *Anthropic* problem,
 * which sent diagnosis in the wrong direction.
 */
export type AgentProviderName = "anthropic" | "openai" | "gemini" | "xai";

export type AgentUnavailableInit = {
  reason: AgentUnavailableReason;
  provider?: AgentProviderName;
  detail?: string;
  /** What puts a configured local model back, for `no_route`: shown instead of the first-time setup. */
  fixes?: readonly string[];
  /**
   * The turn ran on a demo-rooted gateway (`PlatformPaths.demo === true`, I41). Only `no_api_key`
   * reads it, selecting {@link DEMO_NO_LLM_CONFIGURED_MESSAGE}: the real-install guidance names
   * `nimbus.toml` and `nimbus stop && nimbus start`, which in a demo drops `--demo` and would stop
   * the REAL gateway. Set by `runAsk`, the one place every ask client (CLI `ask`, the REPL, the
   * TUI's `engine.askStream`, `nimbus prove "<q>"`) passes through.
   */
  demo?: true;
};

const DEFAULT_AGENT_UNAVAILABLE_INIT: AgentUnavailableInit = { reason: "unknown" };

/**
 * Stable first line of the no-LLM message.
 *
 * Clients match on this to render the guidance cleanly instead of as a raw
 * error. It has to be a substring match rather than an error code because the
 * JSON-RPC transport in `@nimbus-dev/client` rejects with a plain Error
 * carrying only the message — the numeric code never reaches the client. Pinned
 * by a test; if this string changes, the CLI branch that keys on it must move
 * in the same commit.
 */
export const NO_LLM_SENTINEL = "Nimbus needs an LLM for this command.";

/**
 * The guidance itself lives here, not in any one client, so the CLI, the TUI,
 * and the VS Code extension all surface the same two routes. Naming BOTH the
 * local and the hosted route matters: "set an API key" alone reads as "this
 * tool costs money", which is the single most damaging thing the funnel can
 * say — indexing, `nimbus why`, and the agent briefs need no LLM at all.
 *
 * Two facts it must keep: a vendor key is read from the Vault, never the environment, and the local
 * model must clear `[llm] min_reasoning_params` (7), which `llama3.2` (3.2B, the default until 2026-12-23) does not.
 */
const NO_LLM_SETUP = [
  "  Local  — install Ollama (https://ollama.com), then:",
  "             ollama pull llama3.1",
  "             nimbus config set llm.local_model llama3.1",
  "",
  "  Hosted — store your key:  nimbus vault set anthropic.api_key",
  "           then add to nimbus.toml (nimbus config edit):",
  "             [llm.remote.anthropic]",
  "             enabled = true",
  '             model   = "<a model id from the vendor>"',
  "           openai, gemini and xai work the same way.",
  "",
  "Then restart: nimbus stop && nimbus start",
  "",
  "Indexing, `nimbus why`, and the agent briefs all work with no LLM configured.",
].join("\n");

const NO_LLM_CONFIGURED_MESSAGE = `${NO_LLM_SENTINEL}\n\n${NO_LLM_SETUP}`;

/**
 * The demo-root variant (I41). Starts with {@link NO_LLM_SENTINEL} verbatim — every client keys on
 * that substring to render guidance rather than a raw error, so a variant without it would be
 * printed as a failure. Names only `--demo` commands, and points `ask` at the REAL install without
 * telling the reader to edit a config or restart anything from here.
 */
export const DEMO_NO_LLM_CONFIGURED_MESSAGE = [
  `${NO_LLM_SENTINEL} The demo does not configure one.`,
  "",
  "Everything in the tour works without one — try:",
  "  nimbus --demo standup",
  "  nimbus --demo expert payments",
  "  nimbus --demo decisions",
  "",
  "`ask` works on your real install once an LLM is configured (see nimbus doctor).",
].join("\n");

export class GatewayAgentUnavailableError extends Error {
  override readonly name = "GatewayAgentUnavailableError";
  readonly reason: AgentUnavailableReason;
  readonly provider: AgentProviderName | undefined;
  private readonly init: AgentUnavailableInit;

  constructor(init: AgentUnavailableInit = DEFAULT_AGENT_UNAVAILABLE_INIT) {
    super(buildAgentErrorMessage(init));
    this.reason = init.reason;
    this.provider = init.provider;
    this.init = init;
  }

  /**
   * The demo-root (I41) variant of a no-LLM refusal (`no_api_key`, or `no_route` keeping its named
   * providers): the demo guidance never says "edit nimbus.toml" / "nimbus stop". Any other reason
   * is returned unchanged.
   */
  asDemo(): GatewayAgentUnavailableError {
    if (this.reason !== "no_api_key" && this.reason !== "no_route") return this;
    return new GatewayAgentUnavailableError({ ...this.init, demo: true });
  }
}

/**
 * TOTAL over `AgentProviderName`, so adding a vendor id without a label is a COMPILE error rather
 * than a silent downgrade to the generic string — the failure mode that made a Gemini error read
 * as an anonymous one. `undefined` still maps to the generic label, which is the honest answer
 * when the provider genuinely is not known.
 */
const PROVIDER_LABELS: Record<AgentProviderName, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Gemini",
  xai: "xAI",
};

function providerLabel(provider: AgentProviderName | undefined): string {
  return provider === undefined ? "the LLM provider" : PROVIDER_LABELS[provider];
}

function buildAgentErrorMessage(init: AgentUnavailableInit): string {
  const provider = providerLabel(init.provider);
  switch (init.reason) {
    case "no_api_key":
      return init.demo === true ? DEMO_NO_LLM_CONFIGURED_MESSAGE : NO_LLM_CONFIGURED_MESSAGE;
    case "invalid_api_key":
      return `${provider} rejected the API key (HTTP 401). Verify the key is correct and not revoked, then restart the gateway.`;
    case "insufficient_quota":
      return `${provider} account has no credits remaining. Top up your billing balance and retry — no gateway restart needed.`;
    case "rate_limited":
      return `${provider} rate limit hit. Wait a moment and retry, or upgrade your usage tier.`;
    case "model_not_found":
      // Names no env var: `NIMBUS_AGENT_MODEL` / `NIMBUS_CLASSIFIER_MODEL` were removed, and
      // sending someone to check a variable nothing reads is worse than saying nothing. The
      // "vendors retire model ids" clause is there because that is the common cause in practice:
      // `gemini-2.5-pro` still appears in `GET /v1beta/models` while `generateContent` on it
      // 404s for keys issued after its retirement.
      return `${provider} returned 404 for the configured model. Check the \`model\` in your [llm.remote.*] block against the vendor's current model list, and your access tier — vendors retire model ids.`;
    case "provider_error": {
      const detail = init.detail !== undefined && init.detail !== "" ? ` ${init.detail}` : "";
      return `${provider} request failed.${detail}`;
    }
    case "network_error":
      // With a route list the failure names the providers; the network advice stays only for the
      // provider-less shape, where nothing says what was unreachable.
      return init.detail === undefined || init.detail === ""
        ? `Could not reach ${provider}. Check your network connection.`
        : `No LLM route answered: ${init.detail}.`;
    case "no_route": {
      // Still the no-LLM case every client keys on (NO_LLM_SENTINEL first), now naming what was
      // down. On a demo root the demo guidance leads (never "edit nimbus.toml" / "nimbus stop").
      const named = `${init.detail ?? "no LLM route is available"}. Run: nimbus llm status (shows each route).`;
      if (init.demo === true) return `${DEMO_NO_LLM_CONFIGURED_MESSAGE}\n\n${named}`;
      const fixes = init.fixes ?? [];
      const steps =
        fixes.length === 0
          ? NO_LLM_SETUP
          : [...fixes.map((f) => `  ${f}`), "", "Then ask again."].join("\n");
      return `${NO_LLM_SENTINEL} ${named}\n\n${steps}`;
    }
    case "air_gap":
      return "Air-gap mode is on ([llm] enforce_air_gap = true), so the remote intent classifier was not called. Configure a local model ([llm] local_model with Ollama or llama.cpp) to answer without leaving the machine, or unset enforce_air_gap.";
    case "unknown":
      return "Agent unavailable. Check the gateway log for details.";
  }
}

const SAFE_DETAIL_MAX = 160;

function clipDetail(s: string): string {
  const trimmed = s.trim();
  if (trimmed.length <= SAFE_DETAIL_MAX) return trimmed;
  return `${trimmed.slice(0, SAFE_DETAIL_MAX - 1)}…`;
}

type ProviderErrorBody = {
  error?: { type?: string; code?: string; message?: string };
};

function parseProviderErrorBody(body: string): ProviderErrorBody {
  try {
    const parsed = JSON.parse(body) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    /* not JSON */
  }
  return {};
}

export function agentErrorFromHttpResponse(
  provider: AgentProviderName,
  status: number,
  body: string,
): GatewayAgentUnavailableError {
  const parsed = parseProviderErrorBody(body);
  const errInfo = parsed.error ?? {};
  const code = typeof errInfo.code === "string" ? errInfo.code : "";
  const type = typeof errInfo.type === "string" ? errInfo.type : "";
  const msg = typeof errInfo.message === "string" ? errInfo.message : "";
  const lowerMsg = msg.toLowerCase();

  if (status === 401 || code === "invalid_api_key" || type === "authentication_error") {
    return new GatewayAgentUnavailableError({ reason: "invalid_api_key", provider });
  }
  if (
    code === "insufficient_quota" ||
    type === "insufficient_quota" ||
    lowerMsg.includes("credit balance is too low") ||
    lowerMsg.includes("you exceeded your current quota") ||
    lowerMsg.includes("insufficient_quota")
  ) {
    return new GatewayAgentUnavailableError({ reason: "insufficient_quota", provider });
  }
  if (status === 429 || code === "rate_limit_exceeded" || type === "rate_limit_error") {
    return new GatewayAgentUnavailableError({ reason: "rate_limited", provider });
  }
  if (status === 404) {
    return new GatewayAgentUnavailableError({ reason: "model_not_found", provider });
  }
  return new GatewayAgentUnavailableError({
    reason: "provider_error",
    provider,
    detail: msg === "" ? `HTTP ${String(status)}` : `HTTP ${String(status)}: ${clipDetail(msg)}`,
  });
}

/**
 * `enforceAirGap` is the owner's `[llm] enforce_air_gap`, passed in by the caller (which already
 * holds the router) rather than read from config here: it only decides how an empty route table
 * is WORDED, exactly as `engine/router.ts`'s `classifierFailure` does for the classifier.
 */
/**
 * The owner-facing error for a router failure that names the providers involved, or `undefined`
 * when `e` is not one (the caller keeps its own mapping). One mapper for the classifier
 * (`engine/router.ts`) and the answer (`agentErrorFromCaughtError`), so they cannot disagree.
 */
export function routeFailureError(e: unknown): GatewayAgentUnavailableError | undefined {
  if (e instanceof AllRoutesFailedError && e.skipped.length > 0) {
    return new GatewayAgentUnavailableError({
      reason: "network_error",
      detail: describeSkippedRoutes(e.skipped),
    });
  }
  const d = e instanceof NoLlmProviderError ? e.detail : undefined;
  const held = d === undefined ? 0 : d.airGapBlocked.length + (d.belowFloor?.length ?? 0);
  if (d !== undefined && d.skipped.length + held > 0) {
    return new GatewayAgentUnavailableError({
      reason: "no_route",
      detail: describeNoRoute(d),
      fixes: localRouteFixes(d.skipped),
    });
  }
  return undefined;
}

export function agentErrorFromCaughtError(
  e: unknown,
  provider?: AgentProviderName,
  context: { readonly enforceAirGap?: boolean } = {},
): GatewayAgentUnavailableError | null {
  const init = (reason: AgentUnavailableReason): AgentUnavailableInit =>
    provider === undefined ? { reason } : { reason, provider };

  // Checked FIRST, by type rather than message-sniffing: the router throws this when zero routes
  // were even eligible for the task (no key configured, no local model reachable) — the exact
  // "no LLM at all" case the NO_LLM_SENTINEL guidance exists for, not a specific vendor's failure
  // mode. Every other branch below matches on message substrings because it is classifying a
  // REAL vendor HTTP failure whose only surviving signal, by the time it reaches here, is text;
  // this one has a real type to check instead, so it does.
  //
  // Under `enforce_air_gap` an empty route table usually means air-gap held every remote route
  // back, not that no key exists — "set an API key" would send the owner after a key they may
  // already have. `air_gap`'s message names the real cause and the local-model route.
  const named = routeFailureError(e);
  if (named !== undefined) return named;
  if (e instanceof NoLlmProviderError) {
    return new GatewayAgentUnavailableError({
      reason: context.enforceAirGap === true ? "air_gap" : "no_api_key",
    });
  }

  const raw = e instanceof Error ? e.message : String(e);
  const msg = raw.toLowerCase();

  if (
    msg.includes("insufficient_quota") ||
    msg.includes("credit balance is too low") ||
    msg.includes("you exceeded your current quota")
  ) {
    return new GatewayAgentUnavailableError(init("insufficient_quota"));
  }
  if (
    msg.includes("invalid_api_key") ||
    msg.includes("incorrect api key") ||
    msg.includes("missing api key") ||
    msg.includes("401") ||
    msg.includes("unauthorized") ||
    msg.includes("authentication_error")
  ) {
    return new GatewayAgentUnavailableError(init("invalid_api_key"));
  }
  if (msg.includes("rate limit") || msg.includes("429") || msg.includes("rate_limit_error")) {
    return new GatewayAgentUnavailableError(init("rate_limited"));
  }
  if (msg.includes("model_not_found") || msg.includes("does not exist") || msg.includes("404")) {
    return new GatewayAgentUnavailableError(init("model_not_found"));
  }
  return null;
}
