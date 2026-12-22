import type { GapNote } from "@nimbus-dev/sdk";

import type { ServiceConfig } from "../../metrics/dora-config.ts";
import type { OncallServiceBinding } from "../_lib/oncall-types.ts";

/**
 * The substrate holes this command's roadmap row promised and the index cannot fill, disclosed
 * UNCONDITIONALLY.
 *
 * Unconditional follows `ownership`'s and `standup`'s standing-disclaimer precedent: a
 * conditional note is absent exactly when the reader needs it, and all three of these are
 * properties of the INDEX rather than of today's incident, so there is no run on which they stop
 * applying. Each was verified against the connectors rather than the roadmap.
 *
 * They sit in `## Gaps` rather than the preamble because a reserved section is withheld from the
 * model and re-attached verbatim, so a rewrite cannot drop one BY CONSTRUCTION (I31) — strictly
 * stronger than the anchor-phrase check an interleaved sentence gets. What stays in the preamble
 * is only what qualifies the incident SELECTION, which must be read before anything else.
 */
export function substrateGaps(): GapNote[] {
  return [
    {
      category: "missing_entity_type",
      detail:
        "How any earlier incident was resolved is absent and cannot be listed: an incident is " +
        "indexed with its status as its entire body, so no resolution note, remediation step or " +
        "postmortem link exists anywhere in the index. Prior incidents below can say who closed " +
        "one and when, never what they did.",
      remediation:
        "No action available today — the PagerDuty connector indexes no resolution narrative. " +
        "Where your team writes postmortems into a connected wiki, `nimbus ask` over that " +
        "content is the closest available answer.",
    },
    {
      category: "missing_entity_type",
      detail:
        "The contents of the change below are absent: no connector indexes a patch, a changed-" +
        "file list or a commit message body, so a pull request is described by its title and its " +
        "added/removed line counts and nothing more. Those counts say how big a change was, " +
        "never what it did.",
      remediation: "No action available today — open the linked pull request to read the diff.",
    },
    {
      category: "missing_connector",
      detail:
        "Only PagerDuty incidents are covered. OpsGenie has no Nimbus connector, so if your team " +
        "pages through it this brief has nothing to select from and its silence is not evidence " +
        "that nobody is paged.",
      remediation: "No action available today — no OpsGenie connector exists to configure.",
    },
  ];
}

/**
 * Gaps about THIS run's binding — conditional, and about today rather than about the index.
 *
 * **`missing_entity_type` for a gap that is really about CONFIGURATION.** `GapCategory` is a
 * closed five-member union owned by `@nimbus-dev/sdk`, a separate repository, so adding a
 * `missing_config` member is a cross-repo change and not one this command should make on its own.
 * `missing_entity_type` is the established category for "that name does not reach any rows" —
 * `ownership.ts` set the precedent and `changelog.ts`'s `unboundServiceGap` already follows it for
 * this exact situation, an unbound service whose sections are empty because nothing can match.
 *
 * Sync FRESHNESS is deliberately NOT here. It qualifies the incident SELECTION rather than
 * explaining an empty section, so it belongs above the brief rather than at the foot of it — see
 * `oncallDisclosures`, where it is a preamble line.
 */
export function runtimeGaps(args: {
  readonly binding: OncallServiceBinding;
  readonly cfg: ServiceConfig | null;
  readonly hasDeployment: boolean;
  readonly hasChange: boolean;
}): GapNote[] {
  const out: GapNote[] = [];

  if (args.binding.nimbusServiceId === null) {
    out.push({
      category: "missing_entity_type",
      detail:
        args.binding.pagerdutyServiceId === null
          ? "This incident carries no PagerDuty service id, so it cannot be matched to a " +
            "configured service. The deployment, change, CI and chat sections below are empty " +
            "for that reason and not because nothing happened."
          : `No configured service claims the PagerDuty service \`${args.binding.pagerdutyServiceId}\`, ` +
            "so there is no repository, environment or service name to scope by. The deployment, " +
            "change, CI and chat sections below are empty for that reason and not because " +
            "nothing happened.",
      remediation:
        "Add the PagerDuty service id to a `[metrics.dora.<service>]` or `[ci.service.<service>]` " +
        "block in nimbus.toml — the same binding `nimbus metrics dora` already uses.",
    });
  } else if (args.cfg !== null && args.cfg.repos.length === 0) {
    out.push({
      category: "missing_entity_type",
      detail:
        `The service \`${args.binding.nimbusServiceId}\` has no repositories configured, so the ` +
        "change that shipped in the deployment below cannot be identified even when the " +
        "deployment itself is found.",
      remediation: "Add `repos` to that service's `[metrics.dora.<service>]` block in nimbus.toml.",
    });
  }

  // Only when a deploy WAS found and its change was not: with no deploy there is no sha to match
  // on, so naming the merge-metadata hole there would blame the wrong absence.
  if (args.hasDeployment && !args.hasChange && args.cfg !== null && args.cfg.repos.length > 0) {
    out.push({
      category: "missing_connector",
      detail:
        "No pull request could be matched to the deployment below. A deployment is matched to " +
        "its change by merge commit, which only the GitHub connector records — GitLab and " +
        "Bitbucket rows carry none, so on those forges this is always empty, and on GitHub it " +
        "means the deploy carried a commit that no indexed pull request merged.",
      remediation:
        "No remedy on GitLab or Bitbucket today: only the GitHub connector records the merge " +
        "commit this match needs. On GitHub, check the pull request that merged this commit is " +
        "indexed.",
    });
  }

  return out;
}

/** No schedule was ever synced, which is not the same as nobody being on call. */
export function noShiftDataGap(): GapNote {
  return {
    category: "missing_connector",
    detail:
      "No on-call schedule data is indexed, so the brief cannot say who is on call for this " +
      "service. PagerDuty schedules or Jira Service Management Operations have not synced.",
    remediation:
      "Connect PagerDuty (`nimbus connector auth pagerduty`) or Jira Service Management " +
      "(`nimbus connector auth jira`), then let a sync run; the next brief reads the shifts.",
  };
}

/** The anchored sections are empty because there is no instant to look before. */
export function noOpenTimeGap(): GapNote {
  return {
    category: "missing_entity_type",
    detail:
      "This incident carries no recorded open time, so nothing can be placed relative to it: " +
      "the deployment, change and prior-incident sections are empty because there is no " +
      "instant to look before, not because nothing preceded it.",
    remediation:
      "No action available today — the PagerDuty payload for this incident carried no parsable " +
      "`created_at`.",
  };
}
