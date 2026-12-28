// `nimbus supply-chain <target>`. No model rewrites it; the sections are reserved all the same (I31).

import { supplyChainDisclosures } from "../supply-chain-disclosures.ts";
import type {
  ChangeRow,
  Cut,
  LicenseRow,
  ProvenanceState,
  ReleaseFileRow,
  SupplyChainBrief,
  SupplyChainPart,
  SuspectUpgrade,
} from "../supply-chain-types.ts";
import type { RenderOpts } from "./_shared.ts";
import { plural, renderGaps, renderLatency, reserved } from "./_shared.ts";

export const SUPPLY_CHANGES_HEADING = "## Dependency changes";
export const SUPPLY_FILES_HEADING = "## Release files";
export const SUPPLY_PROVENANCE_HEADING = "## Who built the dependencies";
export const SUPPLY_LICENSES_HEADING = "## Licenses";

const counted = (n: number, noun: string): string => `${String(n)} ${plural(n, noun)}`;

function more(list: Cut<unknown>): string[] {
  const left = list.total - list.rows.length;
  return left > 0 ? [`- and ${String(left)} more`] : [];
}

/** Why a release-bound section has nothing to show: never read as "nothing there". */
function notKnown(part: SupplyChainPart, what: string): string {
  if (part.readAt === null) return "Not read yet.";
  if (!part.releaseKnown) return "The latest release is not known yet: see the gaps below.";
  if (part.release === null) return "No published release to compare with.";
  return `${what} were not checked yet for ${part.release}: see the gaps below.`;
}

function advisoryText(row: ChangeRow): string {
  if (row.advisories.length === 0) return "";
  const named = row.advisories.map((a) => `${a.id} (${a.severity})`);
  return `; **known to be vulnerable**: ${named.join(", ")}`;
}

function changeLine(row: ChangeRow): string {
  const versions = [row.from.join(", "), row.to.join(", ")].filter((v) => v !== "").join(" → ");
  return `- ${row.kind} ${row.name} ${versions} (${row.ecosystem}, ${row.scope}, ${row.manifest})${advisoryText(row)}`;
}

function changesOf(part: SupplyChainPart): string[] {
  const { changes } = part;
  if (changes === null) return [notKnown(part, "Dependency changes")];
  if (changes.total === 0) return [`No dependency changed since ${part.release ?? ""}.`];
  return [
    `Since ${part.release ?? ""}: ${String(changes.added)} added, ${String(changes.removed)} removed, ${String(changes.changed)} in another version.`,
    "",
    ...changes.rows.map(changeLine),
    ...more(changes),
  ];
}

const REASONS: Readonly<Record<string, string>> = {
  other_repository: "it was signed for another repository",
  subject_mismatch: "it is for another file",
};

function fileLine(f: ReleaseFileRow): string {
  const built = [f.workflow, f.commit === null ? null : `commit ${f.commit.slice(0, 12)}`, f.level]
    .filter((v) => v !== null)
    .join(", ");
  switch (f.result) {
    case "signed":
      return `- signed: ${f.name} (${built})`;
    case "not_logged":
      return `- attested by GitHub, not in the public log: ${f.name} (${built})`;
    case "failed":
      return `- **failed**: ${f.name}: ${REASONS[f.reason ?? ""] ?? (f.reason ?? "no reason given").replaceAll("_", " ")}`;
    case "none":
      return `- no attestation: ${f.name}`;
  }
}

function filesOf(part: SupplyChainPart): string[] {
  const { files } = part;
  if (files === null) return [notKnown(part, "Release files")];
  if (files.total === 0) return [`${part.release ?? ""} has no file with a digest to check.`];
  return [
    `${part.release ?? ""}: ${String(files.signed)} signed, ${String(files.not_logged)} attested but not in the public log, ${String(files.none)} without attestation, ${String(files.failed)} failed.`,
    "",
    ...files.rows.map(fileLine),
    ...more(files),
  ];
}

const STATE_NAMES: Readonly<Record<ProvenanceState, string>> = {
  attested: "attested",
  partial: "attested in part",
  unverified: "failed the check",
  none: "no attestation",
  withheld: "not sent (your own or private)",
  not_covered: "not covered",
  not_asked: "not asked yet",
};
const STATE_ORDER = Object.keys(STATE_NAMES) as readonly ProvenanceState[];

function suspectLine(s: SuspectUpgrade): string {
  const why = [
    s.repositories === null
      ? null
      : `its repository was ${s.repositories.before} and is now ${s.repositories.now}`,
    s.lostAttestation ? "the earlier version was attested and this one is not" : null,
  ].filter((v) => v !== null);
  return `- **check** ${s.name} ${s.from} → ${s.to} (${s.ecosystem}): ${why.join("; ")}`;
}

function provenanceOf(part: SupplyChainPart, registries: boolean): string[] {
  const suspects =
    part.suspects.total === 0
      ? []
      : [
          "Upgrades that look like a package changing hands:",
          "",
          ...part.suspects.rows.map(suspectLine),
          ...more(part.suspects),
          "",
        ];
  if (part.packages === null) return [...suspects, "The package list has not been read."];
  const total = counted(part.packages.total, "package");
  if (!registries) {
    return [
      ...suspects,
      `${total}. Who built them is not known: npm and PyPI are asked only with \`registries = true\` in \`[supply_chain]\`.`,
    ];
  }
  const { changedWithout } = part.packages;
  const states = part.packages.provenance.map(({ ecosystem, counts }) => {
    const said = STATE_ORDER.filter((s) => (counts[s] ?? 0) > 0);
    const tallies = said.map((s) => `${String(counts[s])} ${STATE_NAMES[s]}`);
    return `- ${ecosystem}: ${tallies.join(", ")}`;
  });
  return [
    ...suspects,
    `${total}. "Attested" means built where the package says it was, not that it is safe.`,
    "",
    ...states,
    ...(changedWithout.total === 0
      ? []
      : [
          "",
          `New at run time since ${part.release ?? ""}, without attestation:`,
          "",
          ...changedWithout.rows.map((name) => `- ${name}`),
          ...more(changedWithout),
        ]),
  ];
}

function licenseLine(row: LicenseRow): string {
  const said = row.stated.length === 0 ? "not stated" : row.stated.join(" / ");
  return `- ${row.name} ${row.version ?? ""}: ${said}`.replace(" :", ":");
}

function licensesOf(part: SupplyChainPart, brief: SupplyChainBrief): string[] {
  const { licenses } = part;
  if (licenses === null) return ["The package list has not been read."];
  const common = licenses.common.map((c) => `${c.license} ${String(c.count)}`).join(", ");
  const known = common === "" ? "No package is known." : `Most common: ${common}.`;
  const counts =
    part.packages === null
      ? `${known} The package list has not been read: these are only the packages that came in since the release.`
      : known;
  if (brief.licenseRule === null) {
    return [`No rule is set (\`license_deny\` or \`license_allow\`). ${counts}`];
  }
  const { violates, unknown } = licenses;
  return [
    `${String(violates.total)} against \`license_${brief.licenseRule.kind}\`, ${String(unknown.total)} that cannot be judged. ${counts}`,
    ...(violates.total === 0
      ? []
      : ["", "Against the rule:", "", ...violates.rows.map(licenseLine), ...more(violates)]),
    ...(unknown.total === 0
      ? []
      : ["", "Cannot be judged:", "", ...unknown.rows.map(licenseLine), ...more(unknown)]),
  ];
}

function section(
  brief: SupplyChainBrief,
  heading: string,
  lines: (part: SupplyChainPart) => string[],
): { heading: string; markdown: string } {
  const several = brief.parts.length > 1;
  const body = brief.parts.flatMap((p) => [
    "",
    ...(several ? [`### ${p.repo}`, ""] : []),
    ...lines(p),
  ]);
  return { heading, markdown: [heading, ...body].join("\n").trimEnd() };
}

export function supplyChainReservedBlocks(
  brief: SupplyChainBrief,
): readonly { heading: string; markdown: string }[] {
  const files = section(brief, SUPPLY_FILES_HEADING, filesOf);
  if (brief.query.file !== null) return [files];
  return [
    section(brief, SUPPLY_CHANGES_HEADING, changesOf),
    files,
    section(brief, SUPPLY_PROVENANCE_HEADING, (p) => provenanceOf(p, brief.registries)),
    section(brief, SUPPLY_LICENSES_HEADING, (p) => licensesOf(p, brief)),
  ];
}

function fileSummary(part: SupplyChainPart, brief: SupplyChainBrief): string {
  const [file] = part.files?.rows ?? [];
  if (file === undefined) return `${brief.query.file ?? ""}: ${notKnown(part, "Release files")}`;
  const said: Readonly<Record<ReleaseFileRow["result"], string>> = {
    signed: `is signed: built by a GitHub workflow of ${part.repo}, and in the public log`,
    not_logged: `was built by a GitHub workflow of ${part.repo}; its attestation is not in the public log`,
    failed: "has an attestation that failed the check",
    none: "has no attestation",
  };
  return `${file.name} of ${part.repo} ${part.release ?? ""} ${said[file.result]}.`;
}

function filesFact(files: SupplyChainPart["files"]): string {
  if (files === null) return "release files not checked";
  if (files.total === 0) return "no release file to check";
  return `${String(files.signed)} of ${counted(files.total, "release file")} signed`;
}

function summaryLine(part: SupplyChainPart, brief: SupplyChainBrief): string {
  if (part.readAt === null) return `${part.repo}: not read yet.`;
  const { changes, files, licenses } = part;
  const facts = [
    changes === null
      ? "dependency changes not known"
      : `${counted(changes.total, "dependency change")} since then`,
    ...(part.newAdvisories > 0
      ? [
          part.newAdvisories === 1
            ? "1 new advisory"
            : `${String(part.newAdvisories)} new advisories`,
        ]
      : []),
    filesFact(files),
    ...(files !== null && files.failed > 0 ? [`${String(files.failed)} failed the check`] : []),
    ...(part.suspects.total > 0 ? [`${counted(part.suspects.total, "upgrade")} to check`] : []),
    ...(brief.licenseRule !== null && licenses !== null
      ? [
          part.packages === null
            ? `${counted(licenses.violates.total, "new package")} against the license rule (the package list has not been read)`
            : `${counted(licenses.violates.total, "package")} against the license rule`,
        ]
      : []),
  ];
  const release = part.releaseKnown ? "(no published release)" : "(latest release not known)";
  return `${part.repo} ${part.release ?? release}: ${facts.join(", ")}.`;
}

function summaryBlock(brief: SupplyChainBrief): string {
  const lines = brief.parts.map((p) =>
    brief.query.file === null ? summaryLine(p, brief) : fileSummary(p, brief),
  );
  return ["## Summary", "", ...(lines.length > 1 ? lines.map((l) => `- ${l}`) : lines)].join("\n");
}

export function renderSupplyChain(brief: SupplyChainBrief, opts?: RenderOpts): string {
  const { repos, file } = brief.query;
  const named = repos.join(", ");
  const subject = file === null ? named : `${file} of ${named}`;
  return [
    `# Supply chain · ${subject}`,
    ...supplyChainDisclosures(brief).map((d) => d.line),
    summaryBlock(brief),
    ...supplyChainReservedBlocks(brief).map((b) => reserved(b.markdown, opts)),
    reserved(renderGaps(brief.gaps), opts).trim(),
    renderLatency(brief.latencyMs),
  ]
    .filter((s) => s !== "")
    .join("\n\n");
}
