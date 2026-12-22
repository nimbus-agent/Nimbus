import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import {
  upsertGraphEntity,
  upsertGraphEntityNamespaced,
  upsertGraphRelation,
} from "../../graph/relationship-graph.ts";
import { cfg, db, HOUR, ME, NOW, seedActiveIncident } from "../testing/oncall.test-helpers.ts";
import {
  OncallIdentityUnresolvedError,
  OncallIncidentNotFoundError,
  OncallNoActiveIncidentError,
} from "./refusals.ts";
import { type SelectIncidentOpts, selectIncident } from "./select-incident.ts";

function assignToMe(d: Database, incidentId: string): void {
  const person = upsertGraphEntityNamespaced(d, {
    type: "person",
    externalId: ME,
    label: ME,
    writer: "symbols",
    metadata: {},
  });
  const page = upsertGraphEntity(d, {
    type: "incident",
    externalId: incidentId,
    label: incidentId,
  });
  upsertGraphRelation(d, person, page, "assigned", NOW);
}

/** Two active incidents: `inc-new` is nobody's, `inc-mine` is older and assigned to {@link ME}. */
function twoIncidents(): Database {
  const d = db();
  seedActiveIncident(d, "inc-new", NOW - HOUR);
  seedActiveIncident(d, "inc-mine", NOW - 5 * HOUR);
  assignToMe(d, "inc-mine");
  return d;
}

/** No identity can be resolved unless the test says who the owner is. */
const nobody = { runGit: async () => "", osUsername: "" } as const;

function pick(d: Database, over: Partial<SelectIncidentOpts>) {
  return selectIncident({ db: d, serviceConfigs: [cfg()], ...nobody, ...over });
}

describe("which incident the brief is about", () => {
  test("a named incident wins over a service and over the owner's own page", async () => {
    const picked = await pick(twoIncidents(), {
      incidentId: "inc-new",
      serviceId: "checkout",
      mePersonIdOverride: ME,
    });
    expect(picked.incident.id).toBe("inc-new");
    expect(picked.selection).toBe("explicit");
    expect(picked.others).toEqual([]);
  });

  test("a service wins over identity, and lists the runner-ups with what `--incident` takes", async () => {
    const picked = await pick(twoIncidents(), { serviceId: "checkout", mePersonIdOverride: ME });
    expect(picked.incident.id).toBe("inc-new");
    expect(picked.selection).toBe("auto_service");
    expect(picked.others).toEqual([
      { id: "inc-mine", title: "inc-mine", openedAtMs: NOW - 5 * HOUR },
    ]);
  });

  test("with neither, only an incident assigned to the owner counts", async () => {
    const picked = await pick(twoIncidents(), { mePersonIdOverride: ME });
    expect(picked.incident.id).toBe("inc-mine");
    expect(picked.selection).toBe("auto_assigned");
    expect(picked.others).toEqual([]);
  });

  test("an empty incident id or service name counts as not given", async () => {
    const picked = await pick(twoIncidents(), {
      incidentId: "",
      serviceId: "",
      mePersonIdOverride: ME,
    });
    expect(picked.selection).toBe("auto_assigned");
  });
});

describe("the refusals say which question went unanswered", () => {
  test("a name that is no incident is refused, and never falls back to another incident", async () => {
    const refused = pick(twoIncidents(), { incidentId: "inc-gone", serviceId: "checkout" });
    await expect(refused).rejects.toBeInstanceOf(OncallIncidentNotFoundError);
    await expect(refused).rejects.toThrow("`inc-gone`");
  });

  test("an unconfigured service is an empty scope, named in the refusal", async () => {
    const refused = pick(twoIncidents(), { serviceId: "nowhere" });
    await expect(refused).rejects.toBeInstanceOf(OncallNoActiveIncidentError);
    await expect(refused).rejects.toThrow("no active incident for service `nowhere`");
  });

  test("an unknown owner is not told they are clear, although incidents are open", async () => {
    await expect(pick(twoIncidents(), {})).rejects.toBeInstanceOf(OncallIdentityUnresolvedError);
  });

  test("a known owner with nothing assigned is told so", async () => {
    const d = db();
    seedActiveIncident(d, "inc-new", NOW - HOUR);
    await expect(pick(d, { mePersonIdOverride: ME })).rejects.toThrow(
      "no active incident is assigned to you",
    );
  });
});
