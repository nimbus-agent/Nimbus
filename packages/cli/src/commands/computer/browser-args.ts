/** Argv parsing for `nimbus computer browser`, including the client-side origin refusals. */

/**
 * Canonicalise one owner-supplied origin, or REFUSE it — CLIENT-side, before any IPC call.
 *
 * The gateway's own `normalizeOrigin` (`computer-use/cu-request-policy.ts`) enforces the exact same
 * rules and refuses anything this function would refuse; this is a DELIBERATE duplication, not a
 * shortcut, because `cli` reaches the gateway over IPC only (no source imports — architectural
 * non-negotiable). Resolving here rather than letting the round trip fail matters for the same
 * reason `exec.ts` resolves filesystem grant paths CLI-side: the gateway's working directory and
 * context are not the caller's, and a caller-relative value would be meaningless by the time it
 * crosses the IPC boundary. A missing `--origin`/`--script-origin` value never reaches here — the
 * arg parser rejects that first.
 *
 * REFUSE-RATHER-THAN-REDUCE, matching the gateway exactly: a path/query/fragment is refused rather
 * than silently widened to the bare origin (that GRANTS MORE than the caller typed), embedded
 * userinfo is refused rather than dropped (the leading label is a look-alike for the real host), and
 * a trailing dot on the hostname is refused (a live request's origin can never carry one, so a
 * stored origin with one would be permanently, silently inert).
 */
export function resolveOrigin(flag: string, raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${flag} must be an absolute http(s) origin, got: ${raw}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`${flag} must use http or https, got: ${raw}`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error(`${flag} must not carry userinfo (user:pass@host), got: ${raw}`);
  }
  if (url.hostname.endsWith(".")) {
    throw new Error(`${flag} must not carry a trailing dot on the hostname, got: ${raw}`);
  }
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new Error(
      `${flag} must be a bare origin (scheme://host[:port]) with no path, query or fragment — ` +
        `the gateway refuses a scoped value rather than widening it to the whole origin. Got: ${raw}`,
    );
  }
  return url.origin;
}

export interface ParsedComputerBrowserArgs {
  readonly navigateOrigins: string[];
  readonly scriptOrigins: string[];
  readonly maxActions?: number;
  readonly maxWallClockMs?: number;
}

const BROWSER_USAGE =
  "Usage: nimbus computer browser --origin <origin> [--origin <origin>]... " +
  "[--script-origin <origin>]... [--max-actions <n>] [--timeout <seconds>]";

/**
 * Parse `nimbus computer browser` argv, resolving every origin to its canonical form (see
 * {@link resolveOrigin}) before it is ever sent.
 *
 * A MISSING `--origin` REFUSES rather than defaulting to an empty allowlist: an empty
 * `navigateOrigins` would open a session in which every navigation is later refused with a
 * confusing message about an origin the caller never had a chance to see coming.
 */
export function parseComputerBrowserArgs(args: readonly string[]): ParsedComputerBrowserArgs {
  const navigateOrigins: string[] = [];
  const scriptOrigins: string[] = [];
  let maxActions: number | undefined;
  let maxWallClockMs: number | undefined;

  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    const next = (): string => {
      const v = args[++i];
      if (v === undefined) throw new Error(`${flag} requires a value\n${BROWSER_USAGE}`);
      return v;
    };
    switch (flag) {
      case "--origin":
        navigateOrigins.push(resolveOrigin("--origin", next()));
        break;
      case "--script-origin":
        scriptOrigins.push(resolveOrigin("--script-origin", next()));
        break;
      case "--max-actions": {
        const n = Number.parseInt(next(), 10);
        if (!Number.isFinite(n) || n <= 0) {
          throw new Error(`--max-actions must be a positive integer\n${BROWSER_USAGE}`);
        }
        maxActions = n;
        break;
      }
      case "--timeout": {
        const n = Number.parseInt(next(), 10);
        if (!Number.isFinite(n) || n <= 0) {
          throw new Error(`--timeout must be a positive integer (seconds)\n${BROWSER_USAGE}`);
        }
        maxWallClockMs = n * 1000;
        break;
      }
      default:
        throw new Error(`Unknown flag: ${flag}\n${BROWSER_USAGE}`);
    }
  }

  if (navigateOrigins.length === 0) {
    throw new Error(`--origin is required (at least one)\n${BROWSER_USAGE}`);
  }

  return {
    navigateOrigins,
    scriptOrigins,
    ...(maxActions === undefined ? {} : { maxActions }),
    ...(maxWallClockMs === undefined ? {} : { maxWallClockMs }),
  };
}
