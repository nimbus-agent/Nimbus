/** The argv grammar of `nimbus media allow-remote` and `media grants revoke`. */

import { MEDIA_LOOKUP_SERVICES } from "./services.ts";

/** A selector's mandatory cap (spec § 18.5): a `--limit` above this is refused, never clamped. */
export const MAX_GRANT_LIMIT = 500;

export interface AllowRemoteArgs {
  readonly itemIds: readonly string[]; // explicit form
  readonly service?: string; // selector form
  readonly sinceDays?: number;
  readonly limit?: number; // MANDATORY in the selector form
}

export interface GrantsRevokeArgs {
  readonly itemId: string;
  readonly modelVendor?: string;
}

/**
 * Parses `nimbus media allow-remote`'s argv (with any `--vendor` already stripped by the caller —
 * vendor selection is a separate concern from WHICH items are being granted).
 *
 * Two mutually exclusive forms: explicit item ids as bare positional args, or a selector
 * (`--service` / `--since` / `--limit`). Mixing them is refused rather than resolved by
 * precedence, and a selector with no `--limit` is refused rather than defaulted — see
 * `MAX_GRANT_LIMIT`'s doc comment.
 */
/** The raw shape `scanAllowRemoteArgs` reads off argv, before any cross-flag rule is applied. */
type AllowRemoteScan = {
  itemIds: string[];
  service: string | undefined;
  sinceDays: number | undefined;
  limit: number | undefined;
  /** Whether ANY selector flag appeared — the signal that decides which of the two forms this is. */
  sawSelectorFlag: boolean;
};

function requireValue(argv: readonly string[], i: number, flag: string): string {
  const value = argv[i + 1];
  if (value === undefined) {
    throw new Error(`nimbus media allow-remote: ${flag} requires a value`);
  }
  return value;
}

function parseSinceDays(value: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error("nimbus media allow-remote: --since must be a non-negative number of days");
  }
  return n;
}

function parseLimit(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error("nimbus media allow-remote: --limit must be a positive integer");
  }
  return n;
}

/**
 * Phase 1: read argv. Each flag's OWN value is validated here (a `--limit` that is not a positive
 * integer is wrong however it is combined); rules that span flags are phase 2's, below.
 */
function scanAllowRemoteArgs(argv: readonly string[]): AllowRemoteScan {
  const itemIds: string[] = [];
  let service: string | undefined;
  let sinceDays: number | undefined;
  let limit: number | undefined;
  let sawSelectorFlag = false;

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === "--service") {
      service = requireValue(argv, i, "--service");
      sawSelectorFlag = true;
      i += 2;
      continue;
    }
    if (arg === "--since") {
      sinceDays = parseSinceDays(requireValue(argv, i, "--since"));
      sawSelectorFlag = true;
      i += 2;
      continue;
    }
    if (arg === "--limit") {
      limit = parseLimit(requireValue(argv, i, "--limit"));
      sawSelectorFlag = true;
      i += 2;
      continue;
    }
    if (arg?.startsWith("--")) {
      throw new Error(`nimbus media allow-remote: unknown flag "${arg}"`);
    }
    if (arg !== undefined && arg.length > 0) {
      itemIds.push(arg);
    }
    i += 1;
  }

  return { itemIds, service, sinceDays, limit, sawSelectorFlag };
}

export function parseAllowRemoteArgs(argv: readonly string[]): AllowRemoteArgs {
  const { itemIds, service, sinceDays, limit, sawSelectorFlag } = scanAllowRemoteArgs(argv);

  if (itemIds.length > 0 && sawSelectorFlag) {
    throw new Error(
      "nimbus media allow-remote: cannot mix explicit item ids with a selector " +
        "(--service/--since/--limit)",
    );
  }

  if (itemIds.length > 0) {
    return { itemIds };
  }

  // A consent preview must never assert a source it cannot substantiate (spec § 18.5/§ 19.6): an
  // unrecognized --service would otherwise reach `sourceLabel`, which defaults anything outside
  // `CLOUD_MEDIA_SERVICES` to "local" -- printing a reassuring falsehood for bytes a third party
  // actually holds. Refuse rather than pass it through, the same posture the explicit-item-id path
  // already takes for an id the scan cannot resolve.
  if (service !== undefined && !MEDIA_LOOKUP_SERVICES.includes(service)) {
    throw new Error(
      `nimbus media allow-remote: unknown --service "${service}" (expected one of: ` +
        `${MEDIA_LOOKUP_SERVICES.join(", ")})`,
    );
  }

  // An unbounded "grant everything" must not be EXPRESSIBLE (spec § 18.5): a missing --limit is
  // a REFUSAL, not a default -- a default would be a number the user never chose.
  if (limit === undefined) {
    throw new Error(
      "nimbus media allow-remote: --limit is required when using a selector " +
        "(--service/--since) instead of explicit item ids -- there is no default, since a " +
        "default would grant a number of items the user never chose",
    );
  }
  if (limit > MAX_GRANT_LIMIT) {
    throw new Error(`nimbus media allow-remote: --limit must be at most ${MAX_GRANT_LIMIT}`);
  }

  return {
    itemIds: [],
    ...(service === undefined ? {} : { service }),
    ...(sinceDays === undefined ? {} : { sinceDays }),
    limit,
  };
}

/**
 * `nimbus media grants revoke <itemId> [--vendor <name>]`. Refuses with no item id (§ 19.7: a
 * revocation always names its target — there is no "revoke everything").
 */
export function parseGrantsRevokeArgs(argv: readonly string[]): GrantsRevokeArgs {
  let itemId: string | undefined;
  let modelVendor: string | undefined;

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === "--vendor") {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new Error("nimbus media grants revoke: --vendor requires a value");
      }
      modelVendor = value;
      i += 2;
      continue;
    }
    if (arg?.startsWith("--")) {
      throw new Error(`nimbus media grants revoke: unknown flag "${arg}"`);
    }
    if (itemId === undefined && arg !== undefined && arg.length > 0) {
      itemId = arg;
    }
    i += 1;
  }

  if (itemId === undefined) {
    throw new Error(
      "nimbus media grants revoke: an item id is required -- refusing to revoke every grant",
    );
  }
  return modelVendor === undefined ? { itemId } : { itemId, modelVendor };
}

export function extractVendorFlag(argv: readonly string[]): { vendor: string; rest: string[] } {
  const rest: string[] = [];
  let vendor: string | undefined;
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === "--vendor") {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new Error("nimbus media allow-remote: --vendor requires a value");
      }
      vendor = value;
      i += 2;
      continue;
    }
    if (arg !== undefined) rest.push(arg);
    i += 1;
  }
  if (vendor === undefined) {
    throw new Error(
      "nimbus media allow-remote: --vendor <name> is required -- naming the destination is the " +
        "whole point of a remote-understanding grant",
    );
  }
  return { vendor, rest };
}
