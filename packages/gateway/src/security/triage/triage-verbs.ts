// packages/gateway/src/security/triage/triage-verbs.ts
// Phase 12 slice 5 (T9): the owner's four triage verbs, per triage target, as the exact tool input the
// target's write row takes. Every combination a verb does not take is refused HERE, before any request
// (no read, no prompt, no write): a flag that does not apply, a missing required flag, a reason outside
// the tool's enum, an empty note or one over the tool's limit (never silently cut).
//
//   Target            | suppress                         | review                      | resolve                    | reopen
//   Semgrep           | ignored, --reason optional (5)   | reviewing                   | fixing                     | reopened
//   SonarQube issue   | --reason false_positive|accepted | refused                     | refused                    | reopen
//   SonarQube hotspot | REVIEWED + SAFE                  | REVIEWED + --resolution     | REVIEWED + FIXED           | TO_REVIEW
//   GitGuardian       | IGNORED, --reason (4) required   | refused                     | RESOLVED, --revoked yes|no | TRIGGERED
//
// The input keys are the tools' own (`@nimbus-dev/connectors` 0.25.0); no tool id is spelled here (D20).
import {
  GITGUARDIAN_IGNORE_REASONS,
  SEMGREP_REASONS,
} from "../../connectors/connector-writes/security-reversibility.ts";

export const TRIAGE_VERBS = ["suppress", "review", "resolve", "reopen"] as const;
export type TriageVerb = (typeof TRIAGE_VERBS)[number];

export const HOTSPOT_RESOLUTIONS = ["safe", "fixed", "acknowledged"] as const;
export type HotspotResolution = (typeof HOTSPOT_RESOLUTIONS)[number];

/** The owner's flags; each is `undefined` when not given. */
export interface TriageFlags {
  readonly reason?: string;
  readonly resolution?: HotspotResolution;
  readonly revoked?: boolean;
  readonly note?: string;
}

export type TriageVerbInput =
  | { readonly ok: true; readonly input: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly reason: string };

/** The facts about the configured vendor a verb may need; only the SonarQube base so far. */
export interface TriageVerbEnv {
  /** True when the SonarQube base is a SonarQube Cloud host (no ACKNOWLEDGED there). */
  readonly sonarCloud: boolean;
}

/** The connector's own refusal text for ACKNOWLEDGED on a SonarQube Cloud base (0.25.0 `hotspotRefusal`). */
export const SONAR_CLOUD_ACKNOWLEDGED_REFUSAL =
  "resolution ACKNOWLEDGED is not available on SonarQube Cloud (sonarcloud.io, sonarqube.us, sonarqube.au)";

/** The hosts of SonarQube Cloud's three regions (the connector's `CLOUD_HOSTS`). */
const SONAR_CLOUD_HOSTS: ReadonlySet<string> = new Set([
  "sonarcloud.io",
  "sonarqube.us",
  "sonarqube.au",
]);

/** Whether a configured SonarQube base (the Vault's `sonarqube.url`; none means the default) is a Cloud host. */
export function isSonarCloudBase(url: string | null | undefined): boolean {
  const raw = url?.trim() ?? "";
  if (raw === "") return true; // the connector's default base is https://sonarcloud.io
  try {
    return SONAR_CLOUD_HOSTS.has(new URL(raw).hostname.toLowerCase());
  } catch {
    // Not a URL: the connector refuses it itself ("SONARQUBE_URL is not a valid URL"), nothing is sent.
    return false;
  }
}

type Fields = Record<string, unknown>;
type Built =
  | { readonly ok: true; readonly fields: Fields }
  | { readonly ok: false; readonly reason: string };

const yes = (fields: Fields): Built => ({ ok: true, fields });
const no = (reason: string): Built => ({ ok: false, reason });

const ONLY_HOTSPOT_RESOLUTION =
  "--resolution applies only to review on a SonarQube security hotspot";
const ONLY_GITGUARDIAN_REVOKED = "--revoked applies only to resolve on a GitGuardian incident";

/** The first flag the target does not take at all, as its refusal. */
function unusedFlag(
  flags: TriageFlags,
  takes: { resolution: boolean; revoked: boolean },
): string | undefined {
  if (!takes.resolution && flags.resolution !== undefined) return ONLY_HOTSPOT_RESOLUTION;
  if (!takes.revoked && flags.revoked !== undefined) return ONLY_GITGUARDIAN_REVOKED;
  return undefined;
}

const SEMGREP_STATE: Readonly<Record<TriageVerb, string>> = {
  suppress: "ignored",
  review: "reviewing",
  resolve: "fixing",
  reopen: "reopened",
};

function semgrepFields(verb: TriageVerb, flags: TriageFlags): Built {
  const unused = unusedFlag(flags, { resolution: false, revoked: false });
  if (unused !== undefined) return no(unused);
  if (flags.reason === undefined) return yes({ state: SEMGREP_STATE[verb] });
  if (verb !== "suppress") return no("--reason applies only to suppress on a Semgrep finding");
  if (!SEMGREP_REASONS.has(flags.reason)) {
    return no(`a Semgrep --reason is one of: ${[...SEMGREP_REASONS].join(", ")}`);
  }
  return yes({ state: "ignored", reason: flags.reason });
}

const SONAR_ISSUE_SUPPRESS: Readonly<Record<string, string>> = {
  false_positive: "falsepositive",
  accepted: "accept",
};

function sonarIssueFields(verb: TriageVerb, flags: TriageFlags): Built {
  const unused = unusedFlag(flags, { resolution: false, revoked: false });
  if (unused !== undefined) return no(unused);
  if (verb === "review" || verb === "resolve") {
    return no(
      `a SonarQube issue has no ${verb} transition: suppress it (--reason false_positive or accepted) or reopen it`,
    );
  }
  if (verb === "reopen") {
    return flags.reason === undefined
      ? yes({ transition: "reopen" })
      : no("--reason applies only to suppress on a SonarQube issue");
  }
  const transition = flags.reason === undefined ? undefined : SONAR_ISSUE_SUPPRESS[flags.reason];
  return transition === undefined
    ? no("suppressing a SonarQube issue needs --reason false_positive or --reason accepted")
    : yes({ transition });
}

const HOTSPOT_RESOLUTION: Readonly<Record<HotspotResolution, string>> = {
  safe: "SAFE",
  fixed: "FIXED",
  acknowledged: "ACKNOWLEDGED",
};

function sonarHotspotFields(verb: TriageVerb, flags: TriageFlags, env: TriageVerbEnv): Built {
  const unused = unusedFlag(flags, { resolution: verb === "review", revoked: false });
  if (unused !== undefined) return no(unused);
  if (flags.reason !== undefined)
    return no("--reason does not apply to a SonarQube security hotspot");
  if (verb === "suppress") return yes({ status: "REVIEWED", resolution: "SAFE" });
  if (verb === "resolve") return yes({ status: "REVIEWED", resolution: "FIXED" });
  if (verb === "reopen") return yes({ status: "TO_REVIEW" });
  if (flags.resolution === undefined) {
    return no(
      "reviewing a SonarQube security hotspot needs --resolution safe, fixed or acknowledged",
    );
  }
  if (flags.resolution === "acknowledged" && env.sonarCloud)
    return no(SONAR_CLOUD_ACKNOWLEDGED_REFUSAL);
  return yes({ status: "REVIEWED", resolution: HOTSPOT_RESOLUTION[flags.resolution] });
}

function gitguardianFields(verb: TriageVerb, flags: TriageFlags): Built {
  const unused = unusedFlag(flags, { resolution: false, revoked: verb === "resolve" });
  if (unused !== undefined) return no(unused);
  if (verb === "review") {
    return no("a GitGuardian incident has no review state: suppress, resolve or reopen it");
  }
  if (verb !== "suppress" && flags.reason !== undefined) {
    return no("--reason applies only to suppress on a GitGuardian incident");
  }
  if (verb === "reopen") return yes({ status: "TRIGGERED" });
  if (verb === "resolve") {
    return flags.revoked === undefined
      ? no("resolving a GitGuardian incident needs --revoked yes or --revoked no")
      : yes({ status: "RESOLVED", secret_revoked: flags.revoked });
  }
  if (flags.reason === undefined || !GITGUARDIAN_IGNORE_REASONS.has(flags.reason)) {
    return no(
      `suppressing a GitGuardian incident needs --reason, one of: ${[...GITGUARDIAN_IGNORE_REASONS].join(", ")}`,
    );
  }
  return yes({ status: "IGNORED", ignore_reason: flags.reason });
}

interface VerbTable {
  readonly vendor: string;
  /** The tool's note key and its limit in characters (the tool's zod `max`). */
  readonly noteKey: string;
  readonly noteMax: number;
  fields(verb: TriageVerb, flags: TriageFlags, env: TriageVerbEnv): Built;
}

/** Keyed like `SECURITY_TRIAGE_TARGETS`: `<service>:<item type>`. */
const VERB_TABLES: Readonly<Record<string, VerbTable>> = Object.freeze({
  "semgrep:finding": { vendor: "Semgrep", noteKey: "note", noteMax: 3000, fields: semgrepFields },
  "sonarqube:code_issue": {
    vendor: "SonarQube",
    noteKey: "comment",
    noteMax: 1000,
    fields: sonarIssueFields,
  },
  "sonarqube:security_hotspot": {
    vendor: "SonarQube",
    noteKey: "comment",
    noteMax: 1000,
    fields: sonarHotspotFields,
  },
  "gitguardian:secret_incident": {
    vendor: "GitGuardian",
    noteKey: "note",
    noteMax: 10_000,
    fields: gitguardianFields,
  },
});

/**
 * The exact tool input for `verb` on a target, from the identifying input the target built (`base`),
 * or why the combination is refused. `targetKey` is the target's `<service>:<item type>`.
 */
export function triageVerbInput(
  targetKey: string,
  base: Readonly<Record<string, unknown>>,
  verb: TriageVerb,
  flags: TriageFlags,
  env: TriageVerbEnv,
): TriageVerbInput {
  const table = Object.hasOwn(VERB_TABLES, targetKey) ? VERB_TABLES[targetKey] : undefined;
  if (table === undefined) return { ok: false, reason: `${targetKey} has no triage verbs` };
  const built = table.fields(verb, flags, env);
  if (!built.ok) return { ok: false, reason: built.reason };
  const note = flags.note;
  if (note === undefined) return { ok: true, input: { ...base, ...built.fields } };
  if (note.trim() === "") return { ok: false, reason: "the note is empty; nothing was sent" };
  if (note.length > table.noteMax) {
    return {
      ok: false,
      reason: `the note is ${String(note.length)} characters; ${table.vendor} takes at most ${String(table.noteMax)} (it was not cut)`,
    };
  }
  return { ok: true, input: { ...base, ...built.fields, [table.noteKey]: note } };
}

/** Whether a verb on this target may need to know the SonarQube base (a hotspot `review --resolution acknowledged`). */
export function needsSonarBase(targetKey: string, verb: TriageVerb, flags: TriageFlags): boolean {
  return (
    targetKey === "sonarqube:security_hotspot" &&
    verb === "review" &&
    flags.resolution === "acknowledged"
  );
}
