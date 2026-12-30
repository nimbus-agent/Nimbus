/** AWS Security Hub's findings as normalized security findings. */

import { normalizePackage, normalizeStatus } from "./normalize.ts";
import {
  advisoryIdsOf,
  BASE,
  type Projector,
  raw,
  severityOf,
  str,
  trivyEcosystem,
} from "./projection-fields.ts";

/** What Amazon Inspector calls its package managers, where Trivy has another word. */
const INSPECTOR_ECOSYSTEMS: Readonly<Record<string, string>> = {
  pythonpkg: "pypi",
  nodepkg: "npm",
  dotnet_deps: "nuget",
};

function inspectorEcosystem(manager: string | null): string | null {
  const key = manager?.toLowerCase() ?? null;
  if (key === null) return null;
  return Object.hasOwn(INSPECTOR_ECOSYSTEMS, key)
    ? (INSPECTOR_ECOSYSTEMS[key] ?? null)
    : trivyEcosystem(key);
}

/**
 * AWS Security Hub names a resource and never a repository. A failed check is one finding per control and resource,
 * however many standards ask for it; the Region is in the key because a control about the account fails per Region. A
 * vulnerability has no key: nobody can say that two reports of it mean the same place. No project reference either: an
 * account holds the work of many repositories, so `[security.project_repos]` cannot give it one.
 */
export const projectSecurityHub: Projector = (meta) => {
  const base = {
    ...BASE,
    source: "securityhub" as const,
    ...severityOf("securityhub", meta),
    status: normalizeStatus("securityhub", {}),
  };
  if (raw(meta, "kind") === "vuln") {
    const ecosystem = inspectorEcosystem(str(meta, "package_manager"));
    return {
      ...base,
      kind: "vuln",
      packageKey: ecosystem === null ? null : normalizePackage(ecosystem, str(meta, "pkg_name")),
      packageVersion: str(meta, "installed_version"),
      fixedVersion: str(meta, "fixed_version"),
      exploitSignal: raw(meta, "exploit_available") === true ? "exploit available" : null,
      advisoryIds: advisoryIdsOf(meta),
    };
  }
  const rule = str(meta, "control_id");
  const resource = str(meta, "resource_id");
  const where = `${str(meta, "account_id") ?? ""}|${str(meta, "region") ?? ""}`;
  return {
    ...base,
    kind: "misconfig",
    rule,
    dedupeKey:
      rule === null || resource === null ? null : `securityhub|${where}|${resource}|${rule}`,
  };
};
