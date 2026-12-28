import type { Database } from "bun:sqlite";

import type { ServiceConfig } from "../../metrics/dora-config.ts";
import {
  selectActiveAssignedIncidents,
  selectActiveIncidentsForPagerdutyServices,
  selectIncidentById,
} from "../_lib/oncall-queries.ts";
import type { OncallIncident, OncallOtherIncident, OncallSelection } from "../_lib/oncall-types.ts";
import { type GitRunner, resolveSelfPerson } from "../_lib/self-person.ts";
import {
  OncallIdentityUnresolvedError,
  OncallIncidentNotFoundError,
  OncallNoActiveIncidentError,
} from "./refusals.ts";

export type SelectIncidentOpts = {
  readonly db: Database;
  /** Explicit incident item id — the `--incident` path. Wins over `serviceId`. */
  readonly incidentId?: string;
  /** Explicit Nimbus service name — the `--service` path, and the only EXTERNAL-safe shape. */
  readonly serviceId?: string;
  readonly serviceConfigs: readonly ServiceConfig[];
  /** `[user] me_person_id`, read from `nimbus.toml` by the caller. It comes before every other clue. */
  readonly mePersonIdOverride?: string;
  /** Injected in tests so no `git` subprocess runs; production passes nothing. */
  readonly runGit?: GitRunner;
  readonly osUsername?: string;
};

export type PickedIncident = {
  incident: OncallIncident;
  selection: OncallSelection;
  others: readonly OncallOtherIncident[];
};

/**
 * Pick the incident this brief will be about.
 *
 * Three shapes in a fixed precedence, and the order is the point: an EXPLICIT id is never
 * second-guessed, an explicit SERVICE narrows without needing to know who is running the command,
 * and only the zero-parameter shape resolves the local owner's identity. `ipc/agents-rpc/params-people.ts`
 * refuses that third shape for an external caller, which is why it is last and separable.
 */
export async function selectIncident(opts: SelectIncidentOpts): Promise<PickedIncident> {
  if (opts.incidentId !== undefined && opts.incidentId !== "") {
    const incident = selectIncidentById(opts.db, opts.incidentId);
    if (incident === null) throw new OncallIncidentNotFoundError(opts.incidentId);
    return { incident, selection: "explicit", others: [] };
  }

  const candidates = await resolveCandidates(opts);
  const [first, ...rest] = candidates.list;
  if (first === undefined) throw new OncallNoActiveIncidentError(candidates.scope);

  return {
    incident: first,
    // Which AUTO mode, not merely "auto": the two select from different populations, and the
    // renderer says something FALSE about the runner-ups if it cannot tell them apart. See
    // `OncallSelection`.
    selection: candidates.selection,
    // Named rather than merely counted: each entry is what `--incident <id>` takes, so the reader
    // can act on the runner-up without going and looking it up.
    others: rest.map((i) => ({ id: i.id, title: i.title, openedAtMs: i.openedAtMs })),
  };
}

async function resolveCandidates(opts: SelectIncidentOpts): Promise<{
  list: readonly OncallIncident[];
  scope: string;
  selection: Exclude<OncallSelection, "explicit">;
}> {
  if (opts.serviceId !== undefined && opts.serviceId !== "") {
    const cfg = opts.serviceConfigs.find((c) => c.serviceId === opts.serviceId);
    // An unconfigured service name yields NO PagerDuty ids, so the query matches nothing and the
    // refusal names the service. Refusing here instead would make `oncall` stricter than
    // `changelog`, which treats an unknown service name as an empty scope rather than an error.
    return {
      list: selectActiveIncidentsForPagerdutyServices(opts.db, cfg?.pagerdutyServices ?? []),
      scope: `for service \`${opts.serviceId}\``,
      // NOT assignee-filtered — this query reads service and status only.
      selection: "auto_service",
    };
  }

  const resolution = await resolveSelfPerson(opts.db, {
    ...(opts.mePersonIdOverride === undefined ? {} : { override: opts.mePersonIdOverride }),
    ...(opts.runGit === undefined ? {} : { runGit: opts.runGit }),
    ...(opts.osUsername === undefined ? {} : { osUsername: opts.osUsername }),
  });
  if (resolution.personId === null) throw new OncallIdentityUnresolvedError();

  return {
    list: selectActiveAssignedIncidents(opts.db, resolution.personId),
    scope: "is assigned to you",
    selection: "auto_assigned",
  };
}
