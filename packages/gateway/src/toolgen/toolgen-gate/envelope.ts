/** The envelope a request asks for: its hosts in the form the broker matches, and the credentials kept. */

import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import {
  type CreateGeneratedToolRequest,
  type ToolCredentialParam,
  ToolgenError,
} from "../toolgen-types.ts";

/**
 * Reduce whatever the owner typed to the bare hostname the broker will compare against.
 *
 * The broker matches `url.hostname` EXACTLY (no suffix matching), so an approved entry of
 * `https://api.example.com/v1` would match nothing at all — a tool approved for a host it can
 * never reach. Normalising here rather than at the broker keeps the artifact the owner approved and
 * the value later compared identical.
 *
 * Rejects anything that does not parse as `https:` -- not just an unparseable string. Without this,
 * an input like `unix:///x` parses cleanly (its own scheme, an empty authority) and returns the
 * EMPTY STRING as `hostname`, which sails past the blank-string check above because that check runs
 * on the raw input, not the parsed result. The broker only ever dials `https:`, so any other scheme
 * -- and a parse that yields no hostname at all -- is refused here rather than silently approved for
 * a host it can never reach.
 */
export function normalizeHost(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "") throw new ToolgenError("ERR_TOOLGEN_HOST_NOT_ALLOWED", "empty host");
  let url: URL;
  try {
    url = new URL(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
  } catch {
    throw new ToolgenError("ERR_TOOLGEN_HOST_NOT_ALLOWED", `unparseable host: ${raw}`);
  }
  if (url.protocol !== "https:" || url.hostname === "") {
    throw new ToolgenError("ERR_TOOLGEN_HOST_NOT_ALLOWED", `only an https host is allowed: ${raw}`);
  }
  return url.hostname;
}

/** The envelope's host list plus the credential bindings that survive filtering against it. */
type ResolvedEnvelope = {
  readonly hosts: readonly string[];
  readonly forApprovedHosts: readonly ToolCredentialParam[];
  readonly forApprovedHostNames: readonly string[];
};

/**
 * Step 4 of the gate's order, still pre-consent: normalise the requested hosts and filter the
 * supplied credentials down to them.
 *
 * Runs ABOVE the draft: the drafting prompt must name the hosts the broker will actually match,
 * and refusing a malformed host before a model call is even attempted beats refusing after.
 */
export function resolveEnvelope(
  req: CreateGeneratedToolRequest,
  credentials: readonly ToolCredentialParam[],
): ResolvedEnvelope {
  // Normalised, not trusted as typed: a user will paste `https://api.example.com/v1` or
  // `api.example.com:443`, and an unnormalised entry would never match the broker's
  // `url.hostname` comparison — silently producing a tool that can reach nothing.
  // Sorted with an EXPLICIT code-point comparator, deliberately not `localeCompare`. This list
  // is rendered verbatim in the owner's approval prompt and stored in the artifact they approve,
  // so the ordering has to be identical on every machine; `localeCompare` is locale-dependent by
  // definition and would let two installs show the same envelope in two different orders. Host
  // names are already lowercased ASCII by `normalizeHost`, so code-point order IS alphabetical
  // here — the comparator makes that a property of the code rather than of the default sort.
  const hosts = [...new Set(req.hosts.map(normalizeHost))].sort(codeUnitCompare);
  if (hosts.length === 0) {
    throw new ToolgenError("ERR_TOOLGEN_HOST_NOT_ALLOWED", "at least one --host is required");
  }
  // Only hosts the owner also granted via --host. The CLI already enforces this, but the gate is
  // the boundary: the prompt and the artifact must never name a host the tool cannot reach.
  //
  // The `host` is REWRITTEN to its normalised form, not merely tested against one. Filtering on
  // `normalizeHost(c.host)` while forwarding `c.host` untouched split one host into two names and
  // broke three things at once, because `normalizeHost` accepts what a user actually types
  // (`https://API.example.com/v1`, `api.example.com:443`) while the Vault key, the approval
  // prompt and the broker each saw a different one of them:
  //   * `bindCredentials` wrote `toolgen.<id>.https://api_pexample_pcom` while
  //     `ToolgenBroker.handleFetch` reads under `url.hostname.toLowerCase()` — the lookup missed
  //     and the tool made UNAUTHENTICATED requests at runtime, after the owner had approved it;
  //   * `credentialHosts` in the artifact and the prompt disagreed with `approvedHosts`, so the
  //     owner approved an envelope that contradicted itself;
  //   * on a DENIAL the revoke targeted a key that was never written, leaving the bearer token in
  //     the Vault under a toolId that will never register — the exact property this gate
  //     otherwise guarantees (a credential bound before consent is revoked on every path that
  //     does not end in registration).
  // One normalised name, everywhere.
  //
  // DE-DUPLICATED by host at the same time, keeping the LAST entry for a repeated host. Two
  // `--credential` entries can name one host after normalisation (`api.example.com=a` and
  // `API.example.com:443=b`), and without this the tool would take two Vault writes for one key
  // and name that host TWICE in the artifact and the approval prompt. LAST rather than first
  // because that is what the Vault would end up holding anyway: `bindCredentials` is a sequential
  // per-host write loop, so the later token overwrites the earlier one. De-duplicating here makes
  // the disclosed list agree with the stored value instead of merely being shorter.
  const byHost = new Map<string, ToolCredentialParam>();
  for (const c of credentials) {
    const host = normalizeHost(c.host);
    if (!hosts.includes(host)) continue;
    byHost.set(host, { host, binding: c.binding });
  }
  const forApprovedHosts = [...byHost.values()];
  // NAMES ONLY -- computed once and used by the gate both to tell the draft what will be sent, and
  // (after `bindCredentials` is about to be called) as the ATTEMPTED cleanup set. See
  // `CredentialCleanup` for why cleanup needs this rather than `bindCredentials`'s return value.
  // Already unique — `forApprovedHosts` is keyed by host above.
  return { hosts, forApprovedHosts, forApprovedHostNames: forApprovedHosts.map((c) => c.host) };
}
