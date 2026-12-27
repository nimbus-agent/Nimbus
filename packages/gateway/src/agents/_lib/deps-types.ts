/**
 * The data `nimbus deps update` assembles (Phase 12 slice 7, rulings U6–U8, U12): per open dependency-bot PR, per
 * assessed bump, the six evidence sections and the risk score. Task 7.4's `DepsUpdateBrief` and renderer are built on
 * these types; slice 8's deps-watch reuses them, so they live in `agents/_lib/` (D22(d)).
 *
 * Every string that came from the index or a bot PR (package names, versions, titles, paths, owner labels, advisory
 * ids, repo names) is kept RAW here, only length-capped where it entered ({@link DEPS_TEXT_CAPS}); the renderer
 * hardens each one (`hardenedPlain` / `hardenedTitleLink`). The one exception is {@link DepsUpstreamOutcome}, whose
 * issue titles the upstream reader already hardened.
 */
import type { DepsUpstreamOutcome } from "./deps-upstream.ts";
import type { BumpJump } from "./deps-version.ts";
import type { GapNote } from "./findings.ts";

/** Where untrusted text is capped as it enters this data (the renderer caps again for display). */
export const DEPS_TEXT_CAPS = { package: 214, version: 128, title: 200, path: 300 } as const;

/** Open bot PRs assessed per brief, after the `<pkg>` / `--service` filters (U6). */
export const DEPS_PR_CAP = 25;
/** Upstream issue searches per invocation, whatever the scope (U4); the reader enforces it. */
export const DEPS_UPSTREAM_MAX_CALLS = 5;
/** Bumps assessed per PR (U6). */
export const DEPS_BUMP_CAP = 20;
/** Importing files listed per bump (U7 §1); the total is still counted. */
export const DEPS_IMPORT_FILES_CAP = 20;
/** Past merged bumps of the same package shown per bump (U7 §4). */
export const DEPS_HISTORY_CAP = 10;
/** An incident opened within this long after a past bump's merge counts as following it (U7 §4). */
export const DEPS_INCIDENT_WINDOW_MS = 7 * 86_400_000;
/** Incident records kept per owning service; one more is read to tell "exactly 500" from "more" (U7 §4). */
export const DEPS_INCIDENTS_PER_SERVICE = 500;
/**
 * Revert matching compares PR titles up to this length, never at the display cap. Stored PR titles are not capped
 * at it (slice 6's bot-PR parser only reads this much of a title as parser input), so a longer title cannot be
 * matched: its `matchTitle` is null and its reverts are "not known", never "none".
 */
export const DEPS_MATCH_TITLE_MAX = 1000;
/** Why "no file imports it" is never proven: filesystem v2 stops at a root's `code_max_files`. */
export const DEPS_IMPORT_FILES_BOUND =
  "only the first files of a folder are read, up to code_max_files";

/** One dependency bump as slice 6 parsed it, re-read and length-capped. */
export interface DepsBump {
  readonly bot: string;
  /** Slice 6's spelling (`npm`, `pip`, `gomod`, ...), or null when the PR did not say. */
  readonly ecosystem: string | null;
  readonly package: string;
  readonly from: string | null;
  readonly to: string;
  readonly manifestPath: string | null;
  readonly sourceRepoUrl: string | null;
}

/** An indexed GitHub PR row as the deps readers return it. */
export interface DepsPrRow {
  readonly itemId: string;
  /** `owner/name`. */
  readonly repo: string;
  readonly number: number;
  /** Capped at {@link DEPS_TEXT_CAPS}.title, for display. */
  readonly title: string;
  /** The full title when it is at most {@link DEPS_MATCH_TITLE_MAX} long, else null; only for revert matching. */
  readonly matchTitle: string | null;
  readonly url: string | null;
  readonly modifiedAt: number;
  readonly bot: string | null;
  readonly kind: "maintenance" | null;
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly mergedAt: number | null;
  /** Null when the PR carries no readable `dependency_bumps` array; entries that did not read are dropped. */
  readonly bumps: readonly DepsBump[] | null;
  /** Entries of `dependency_bumps` that were not a readable bump. */
  readonly unreadableBumps: number;
}

/** §1 Your code that uses it. */
export type DepsImportsSection =
  | { readonly status: "no_import_data" }
  | {
      readonly status: "searched";
      /** `linked`: roots tracking the PR's repo; `all_roots`: no root is linked, so every root was searched. */
      readonly scope: "linked" | "all_roots";
      readonly files: readonly DepsImportFile[];
      /** Every importing file found (the list stops at {@link DEPS_IMPORT_FILES_CAP}); a lower bound when `partial`. */
      readonly total: number;
      /** The import read hit its row cap: `total` is "at least N" and a 0 is never scored. */
      readonly partial: boolean;
      /** npm only, linked roots only, when no import was found: manifests (`package.json`) that declare it. */
      readonly declaredIn: readonly string[];
      /** The manifest read hit its row cap: `declaredIn` lists only some of them. */
      readonly declaredInPartial: boolean;
      /**
       * Whether the linked roots have any `code_import` item at all: lets the renderer tell "no import data for this
       * checkout" from "no indexed file imports it". Informational only; the score does not read it (a zero is always
       * unknown, controller ruling I4).
       */
      readonly linkedRootsHaveImportData: boolean;
    };

export interface DepsImportFile {
  readonly repoRoot: string;
  readonly path: string;
  /** The first owner's label from the ownership graph, or null. */
  readonly owner: string | null;
}

/** A finding group named by its advisory ids and severity. */
export interface DepsFindingRef {
  readonly advisoryIds: readonly string[];
  readonly severity: string;
  readonly packageVersion: string | null;
  readonly fixedVersion: string | null;
  /** `github:owner/name` (lower-cased), or null. */
  readonly repoUrn: string | null;
}

/**
 * §2 What this bump fixes. `not_matched` = no ecosystem or no `from`: a Gap, never "fixes nothing". A "fixes nothing"
 * reading (no `fixed` finding) may be written ONLY when `complete` is true; otherwise the renderer lists
 * `notComparable` (and that `from` could not be read, when `fromComparable` is false).
 */
export type DepsFixesSection =
  | { readonly status: "not_matched"; readonly why: "ecosystem_unknown" | "from_unknown" }
  | {
      readonly status: "matched";
      /** Open findings at `from` on this repo that the bump fixes. */
      readonly fixed: readonly DepsFindingRef[];
      /** Open findings at `from` on this repo whose listed fix is outside the bump, or that list none. */
      readonly notFixed: readonly DepsFindingRef[];
      /** Findings whose versions could not be compared (counted in Gaps). */
      readonly notComparable: number;
      /** Whether `from` itself is a readable version for the ecosystem. */
      readonly fromComparable: boolean;
      /** True only when the read was complete, `from` was comparable and every finding compared. */
      readonly complete: boolean;
    };

/**
 * §3 What is known about the target version. The sentence "No finding is indexed at <to>. That does not mean it is
 * clean." may be written ONLY when `findings` is empty AND `complete` is true; otherwise the renderer lists
 * `notComparable` (and that `to` could not be read, when `toComparable` is false).
 */
export type DepsTargetSection =
  | { readonly status: "not_matched"; readonly why: "ecosystem_unknown" }
  | {
      readonly status: "matched";
      readonly findings: readonly DepsFindingRef[];
      /** Findings of the package whose versions could not be compared with `to`. */
      readonly notComparable: number;
      /** Whether `to` itself is a readable version for the ecosystem. */
      readonly toComparable: boolean;
      /** True only when the read was complete, `to` was comparable and every finding's version was comparable. */
      readonly complete: boolean;
    };

/** CI state of a set of runs: the latest run per workflow, failure > running > all success; else unknown. */
export type DepsCiState = "failure" | "running" | "success" | "unknown";

export interface DepsCiSummary {
  readonly state: DepsCiState;
  /** Latest run per workflow considered. 0 = no run indexed (state unknown). */
  readonly runs: number;
  /** False when the run read hit its row cap (then only `failure` is kept; anything else reads `unknown`). */
  readonly complete: boolean;
}

/** One past merged bump of the same package. */
export interface DepsPastBump {
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  readonly from: string | null;
  readonly to: string;
  readonly mergedAt: number | null;
  /** Indexed PRs on the same repo titled exactly `Revert "<title>"` (optionally ` (#N)`). */
  readonly reverts: readonly { readonly number: number; readonly title: string }[];
  /** False when the revert-candidate read hit its row cap: no revert found is then not "none". */
  readonly revertsComplete: boolean;
  /** Incidents of an owning service opened within 7 days after the merge; empty when not checked. */
  readonly incidents: readonly {
    readonly service: string;
    readonly title: string;
    readonly openedAtMs: number;
  }[];
  /**
   * False when an owning service's incident read was truncated (a 501st record) and this bump's window starts at
   * or before the oldest record kept: incidents in its window may not have been read.
   */
  readonly incidentsComplete: boolean;
  /** Service ids whose `ServiceView.repos` contain this repo. */
  readonly owningServices: readonly string[];
  /** CI on the past bump's branch, or null when not matched ("past CI not known"). Shown, never scored. */
  readonly ci: DepsCiSummary | null;
}

/** §4 Your history with this package. */
export interface DepsHistorySection {
  /** Newest first, at most {@link DEPS_HISTORY_CAP}. */
  readonly past: readonly DepsPastBump[];
  /** Every past merged bump of the package found (the list stops at the cap). */
  readonly total: number;
  /** The merged bot-PR scan hit its cap: `total` is a lower bound and older bumps were not read. */
  readonly totalIsLowerBound: boolean;
}

/** §5 CI of THIS PR: on its head commit, or null when the head commit is not known (a Gap). */
export type DepsCiSection = DepsCiSummary | null;

export type DepsRiskFactorId = "jump" | "imports" | "incidents" | "reverts" | "ci" | "upstream";

/** One scored factor. `value` null = unknown: it renders, and never counts as 0. */
export interface DepsRiskFactor {
  readonly id: DepsRiskFactorId;
  readonly value: number | null;
  /** Fixed text plus counts and enum values; carries no untrusted string. */
  readonly evidence: string;
}

export interface DepsBumpRisk {
  /** 0..1 rounded to 2 decimals, or null (`unknown`) when the known weight is below the floor. */
  readonly score: number | null;
  readonly factors: readonly DepsRiskFactor[];
  /** Σ weights of the known factors. */
  readonly knownWeight: number;
  /** True when §2 found at least one fixed open finding and the relief was subtracted. */
  readonly fixRelief: boolean;
}

export interface DepsBumpAssessment {
  readonly bump: DepsBump;
  readonly jump: BumpJump | null;
  readonly imports: DepsImportsSection;
  readonly fixes: DepsFixesSection;
  readonly target: DepsTargetSection;
  readonly history: DepsHistorySection;
  /** §6. Null only before the upstream step ran. */
  readonly upstream: DepsUpstreamOutcome | null;
  readonly risk: DepsBumpRisk;
}

export interface DepsPrAssessment {
  readonly itemId: string;
  readonly repo: string;
  readonly number: number;
  readonly title: string;
  readonly url: string | null;
  readonly bot: string | null;
  /** `maintenance`: a lock-file maintenance PR, listed with no per-bump sections. */
  readonly kind: "bumps" | "maintenance";
  /** False when the time budget ran out before this PR was read: then `ci` is null because it was not read. */
  readonly reached: boolean;
  readonly ci: DepsCiSection;
  readonly bumps: readonly DepsBumpAssessment[];
  /** Bumps on the PR (readable ones). */
  readonly bumpsTotal: number;
  /** Bumps left out by `<pkg>`. */
  readonly bumpsFilteredOut: number;
  /** Bumps not assessed: past the {@link DEPS_BUMP_CAP} or the time budget (each counted in Gaps). */
  readonly bumpsNotAssessed: number;
  /** The max over the assessed bumps' known scores; null when every one is unknown (or there are none). */
  readonly score: number | null;
}

/** Every fixed reason a part of the brief is missing. The text never carries provider or error text. */
export const DEPS_GAP_REASONS = {
  pr_cap: `more open dependency-bot PRs matched than the ${DEPS_PR_CAP}-PR cap; the rest were not assessed`,
  scan_cap: "more dependency-bot PRs are indexed than one brief reads; the oldest were not read",
  pr_unparsed: "its text did not parse; no bump was read",
  pr_unreadable: "an open dependency-bot PR has no readable repository or number; it was skipped",
  bumps_unreadable: "some bump entries were not readable and were skipped",
  bump_cap: `more bumps than the ${DEPS_BUMP_CAP}-bump cap; the rest were not assessed`,
  budget: "the time budget ran out before this was assessed",
  imports_no_data:
    "no import data for this ecosystem (imports are indexed for JavaScript/TypeScript and Python only)",
  imports_no_linked_root:
    "no local checkout is linked to this repository; imports were searched in all your indexed code and are not scored",
  findings_ecosystem_unknown: "ecosystem unknown; security findings not matched",
  findings_from_unknown: "the bump names no current version; what it fixes is not known",
  from_not_comparable:
    "the current version is not one readable version (a range, a commit or an unknown format); what the bump fixes is not known",
  target_not_comparable:
    "the target version is not one readable version (a range, a commit or an unknown format); findings at it were not matched",
  findings_not_comparable:
    "some findings' versions could not be compared, so they were not counted",
  history_no_merged_at: "a past bump has no merge time; incidents after it are not known",
  history_incidents_truncated: `a service has more than ${DEPS_INCIDENTS_PER_SERVICE} incident records; older ones were not read`,
  history_scan_cap:
    "more merged dependency-bot PRs are indexed than one brief reads; the oldest were not read",
  ci_no_head_sha: "this PR's head commit is not known; its CI is not known",
  ci_past_unknown: "past CI not known (no branch match in the indexed CI runs)",
  ci_truncated:
    "more CI runs are indexed for this commit or branch than one brief reads; only a failure is reported",
  imports_truncated:
    "the import index is larger than one brief reads; the files listed are at least those importing it, and none found is not scored",
  declared_truncated:
    "more manifests declare this package than one brief reads; only some are listed",
  reverts_title_too_long: `a past bump's title is longer than ${DEPS_MATCH_TITLE_MAX} characters; its reverts are not known`,
  reverts_truncated:
    "more revert-titled PRs are indexed on this repository than one brief reads; reverts are not known",
  history_incidents_partial:
    "a past bump's 7-day window is older than the incident records read for its service; incidents after it are not known",
  history_incidents_undated:
    "a service has an incident record with no open time; whether it fell in a past bump's window is not known",
  history_window_open:
    "a past bump merged less than 7 days ago; incidents in the rest of its window are not known yet",
  upstream: "upstream issues not read",
} as const;

export type DepsGapCode = keyof typeof DEPS_GAP_REASONS;

/** A data gap: a fixed reason, the raw subject it is about (renderer-hardened), and a count when it counts. */
export interface DepsGap {
  readonly code: DepsGapCode;
  readonly reason: string;
  /** e.g. `owner/name#12` or `owner/name#12 lodash`; raw. */
  readonly subject: string | null;
  readonly count: number | null;
}

export interface DepsScopeSummary {
  readonly pkg: string | null;
  /** The resolved service id, when `--service` was given. */
  readonly service: string | null;
  /** Open bot PRs that passed the filters (before the cap). */
  readonly matched: number;
  readonly assessed: number;
  /** Distinct `owner/name` of the assessed PRs, sorted. */
  readonly repos: readonly string[];
}

export type DepsUpdateResult =
  | {
      readonly ok: true;
      readonly scope: DepsScopeSummary;
      readonly prs: readonly DepsPrAssessment[];
      readonly gaps: readonly DepsGap[];
    }
  | { readonly ok: false; readonly message: string };

/** How section 6 was read this run: live searches, or none and why (`--offline`, a demo gateway, no reader). */
export type DepsUpstreamMode = "live" | "offline" | "demo" | "unavailable";

/**
 * The `deps_update` brief (U9). `gaps` is the rendered form of {@link dataGaps} (each subject hardened once, when the
 * brief is built), which the shared `## Gaps` renderer prints; `dataGaps` keeps the typed codes, raw, for `--json` and
 * slice 8. Every other string is raw, hardened by the renderer.
 */
export type DepsUpdateBrief = {
  kind: "deps_update";
  agentVersion: 1;
  generatedAt: number;
  latencyMs: number;
  gaps: GapNote[];
  scope: DepsScopeSummary;
  upstreamMode: DepsUpstreamMode;
  prs: readonly DepsPrAssessment[];
  dataGaps: readonly DepsGap[];
};
