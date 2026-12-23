/**
 * `[supply_chain]` (Phase 12 Wave 4, invariant I70):
 *
 * ```toml
 * [supply_chain]
 * repos = ["acme/api"]            # owner/name on github.com; none = nothing runs
 * registries = true               # default false: ask npm and PyPI, which sends them package names
 * private_packages = ["@acme/*"]  # never sent to a registry
 * license_deny = ["AGPL-3.0-*"]   # or license_allow, not both
 * ```
 *
 * GitHub's data does not say which registry a package comes from. So with `registries = true`, a
 * private package without a scope, and any private PyPI package, IS sent unless `private_packages`
 * lists it; that is why it is off by default. The section is refused whole when any of it is wrong,
 * and nothing runs then. A role pack cannot set it.
 */
import { isRepositoryName } from "../supplychain/repository-name.ts";
import type { EffectiveSection } from "./layered-merge.ts";
import {
  loadStrictConfig,
  type StrictConfig,
  StrictSectionError,
  strictSections,
  strictStrings,
  strictTable,
} from "./strict-section.ts";

export const SUPPLY_CHAIN_MAX_REPOS = 20;
const MAX_PATTERNS = 200;
const KEYS = ["repos", "registries", "private_packages", "license_deny", "license_allow"];
/** A package name with `*` allowed anywhere; a scope is optional. */
const PACKAGE_PATTERN = /^(?:@[\w.~*-]{1,100}\/)?[\w.~*-]{1,214}$/;
/** An SPDX licence id, `*` at its end allowed, with an optional exception. */
const LICENSE_RULE = /^[A-Za-z0-9.-]{1,80}(?:\*|\+)?(?: WITH [A-Za-z0-9.-]{1,80})?$/;

export interface LicenseRule {
  readonly kind: "deny" | "allow";
  readonly ids: readonly string[];
}

export interface SupplyChainConfig {
  /** Lower-case `owner/name`. */
  readonly repos: readonly string[];
  readonly registries: boolean;
  readonly privatePackages: readonly string[];
  readonly licenseRule: LicenseRule | undefined;
}

const NOTHING: SupplyChainConfig = Object.freeze({
  repos: [],
  registries: false,
  privatePackages: [],
  licenseRule: undefined,
});

const lower = (v: string): string => v.toLowerCase();

function licenseRule(table: Record<string, unknown>): LicenseRule | undefined {
  const lists = (["deny", "allow"] as const).map((kind) => {
    const key = `license_${kind}`;
    const ids = strictStrings(
      table[key],
      `[supply_chain].${key}`,
      { max: MAX_PATTERNS, ok: (v) => LICENSE_RULE.test(v), expected: "an SPDX licence id" },
      lower,
    );
    return { kind, ids };
  });
  const set = lists.filter((l) => table[`license_${l.kind}`] !== undefined);
  if (set.length > 1) {
    throw new StrictSectionError(
      "[supply_chain]: set license_deny or license_allow, not both: together they leave licences no rule speaks of",
    );
  }
  return set[0];
}

/** The config from the layered sections; throws `StrictSectionError`. */
export function readSupplyChainConfig(sections: readonly EffectiveSection[]): SupplyChainConfig {
  const [section, ...more] = strictSections(sections, "supply_chain");
  if (section === undefined) return NOTHING;
  if (more.length > 0 || section.isArray || section.header !== "supply_chain") {
    throw new StrictSectionError("only one [supply_chain] table is known");
  }
  const table = strictTable(section, "[supply_chain]", KEYS);
  const registries = table["registries"] ?? false;
  if (typeof registries !== "boolean") {
    throw new StrictSectionError("[supply_chain].registries must be true or false");
  }
  const repos = strictStrings(
    table["repos"],
    "[supply_chain].repos",
    { max: SUPPLY_CHAIN_MAX_REPOS, ok: isRepositoryName, expected: "an owner/name on github.com" },
    lower,
  );
  const privatePackages = strictStrings(
    table["private_packages"],
    "[supply_chain].private_packages",
    {
      max: MAX_PATTERNS,
      ok: (v) => PACKAGE_PATTERN.test(v),
      expected: "a package name or pattern",
    },
  );
  return Object.freeze({
    repos: repos.map(lower),
    registries,
    privatePackages,
    licenseRule: licenseRule(table),
  });
}

/** Read per use, so an edit takes effect on the next run. */
export function loadSupplyChainConfig(configDir: string): StrictConfig<SupplyChainConfig> {
  return loadStrictConfig(configDir, "supply_chain", readSupplyChainConfig);
}
