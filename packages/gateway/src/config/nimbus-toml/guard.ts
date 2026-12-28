import { parseStrictStringList } from "../strict-string-list.ts";
import { forEachSectionEntry, loadTomlSectionFromConfig } from "./shared.ts";

/** `[guard]`: `own_domains` lists the owner's own mail domains (never a public webmail domain). */
export interface NimbusGuardToml {
  ownDomains: string[];
}

export const DEFAULT_NIMBUS_GUARD_TOML: NimbusGuardToml = { ownDomains: [] };

/** Validate the parsed `[guard]` table. A non-string entry is a config error. */
export function parseGuardToml(raw: unknown): NimbusGuardToml {
  if (raw === null || raw === undefined) return { ownDomains: [] };
  if (typeof raw !== "object") throw new TypeError("[guard] must be a table");
  const list = (raw as Record<string, unknown>)["own_domains"];
  if (list === undefined) return { ownDomains: [] };
  if (!Array.isArray(list) || list.some((x) => typeof x !== "string")) {
    throw new TypeError("[guard].own_domains must be a list of strings");
  }
  if (list.length > 64) throw new RangeError("[guard].own_domains has more than 64 entries");
  return { ownDomains: (list as string[]).map((d) => d.trim().toLowerCase()) };
}

export function parseNimbusGuardToml(source: string): NimbusGuardToml {
  let ownDomains: unknown;
  forEachSectionEntry(source, "[guard]", (key, valRaw) => {
    if (key !== "own_domains") return;
    // The shared strict parser refuses an empty list; here `[]` is a valid "no own domains".
    if (/^\[\s*\]$/.test(valRaw.trim())) {
      ownDomains = [];
      return;
    }
    const list = parseStrictStringList(valRaw, () => true);
    if (list === undefined) {
      throw new TypeError("[guard].own_domains must be a list of at most 64 quoted domains");
    }
    ownDomains = list;
  });
  return parseGuardToml({ own_domains: ownDomains });
}

export function loadNimbusGuardFromConfigDir(configDir: string): NimbusGuardToml {
  return loadTomlSectionFromConfig(
    configDir,
    "guard",
    DEFAULT_NIMBUS_GUARD_TOML,
    parseNimbusGuardToml,
  );
}
