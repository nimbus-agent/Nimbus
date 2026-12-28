/** What the owner is told about the copy, as lines or as JSON; a licence warns and never refuses. */

import { nonOsiLicenseIds, readManifestLicense } from "@nimbus-dev/registry-format";
import { stripControlChars as clean } from "../../lib/strip-control-chars.ts";
import type { CloneSource, Plan } from "./context.ts";

const LICENCE_ADVICE = "make sure the licence lets you modify and redistribute this code.";

interface LicenseView {
  line: string;
  value: string | null;
  warning: string | null;
}

export interface CloneResult {
  license: LicenseView;
  repository: string | null;
  /** `--publisher` only: the original publisher's `funding` links were dropped from the copy. */
  fundingRemoved: boolean;
}

const FUNDING_REMOVED = "Funding links were removed; add your own before you publish.";

/** Whether the copy drops the manifest's `funding`: only a `--publisher` clone, which re-publishes. */
export function dropsFunding(manifest: Record<string, unknown>, plan: Plan): boolean {
  return plan.publisher !== undefined && plan.newId !== undefined && "funding" in manifest;
}

export function verifiedText(v: CloneSource["verifiedPublisher"]): string {
  return v === null ? "Unverified publisher" : `Verified publisher: @${clean(v.github)}`;
}

// ---- phase 7: the report ---------------------------------------------------------------------

export function licenseView(manifest: Record<string, unknown>): LicenseView {
  const l = readManifestLicense(manifest);
  if (l.kind === "absent") {
    return { line: "License: not declared", value: null, warning: "no licence is declared" };
  }
  if (l.kind === "invalid") {
    return {
      line: "License: (invalid, ignored)",
      value: null,
      warning: "the declared licence is malformed",
    };
  }
  const ids = nonOsiLicenseIds(l.value);
  return {
    line: `License: ${clean(l.value)}`,
    value: l.value,
    warning: ids.length === 0 ? null : `${ids.join(", ")} is not an OSI-approved licence id`,
  };
}

function nextSteps(plan: Plan, src: CloneSource): string[] {
  const dir = clean(plan.into);
  if (plan.publisher !== undefined) {
    return [`Sign it first: nimbus extension keygen (once), then nimbus extension sign ${dir}`];
  }
  return [
    `Install it unsigned with: nimbus extension install ${dir}`,
    `(refused while ${clean(src.id)} is installed: remove it first or clone with --publisher)`,
  ];
}

export function humanLines(plan: Plan, src: CloneSource, r: CloneResult): string[] {
  const lines = [
    `Cloned ${clean(src.id)}@${clean(src.version)} from ${clean(src.registry)} into ${clean(plan.into)}`,
    `Original publisher: ${clean(src.publisherId)} (key ${clean(src.keyFingerprint)}), ${verifiedText(src.verifiedPublisher)}`,
    r.license.line,
  ];
  if (r.license.warning !== null) {
    lines.push(`Warning: ${clean(r.license.warning)}; ${LICENCE_ADVICE}`);
  }
  lines.push(
    r.repository === null
      ? "This copy is built JavaScript (dist/); the package names no source repository."
      : `Source: https://github.com/${clean(r.repository)}`,
  );
  if (r.fundingRemoved) lines.push(FUNDING_REMOVED);
  return [...lines, ...nextSteps(plan, src)];
}

export function jsonReport(plan: Plan, src: CloneSource, r: CloneResult): string {
  const v = src.verifiedPublisher;
  const cleanOrNull = (s: string | null): string | null => (s === null ? null : clean(s));
  return `${JSON.stringify(
    {
      id: clean(src.id),
      version: clean(src.version),
      registry: clean(src.registry),
      into: plan.into,
      publisherId: clean(src.publisherId),
      keyFingerprint: clean(src.keyFingerprint),
      verifiedPublisher:
        v === null ? null : { github: clean(v.github), verifiedAt: clean(v.verifiedAt) },
      license: cleanOrNull(r.license.value),
      licenseWarning: cleanOrNull(r.license.warning),
      repository: cleanOrNull(r.repository),
      newId: plan.newId ?? null,
      fundingRemoved: r.fundingRemoved,
    },
    null,
    2,
  )}\n`;
}
