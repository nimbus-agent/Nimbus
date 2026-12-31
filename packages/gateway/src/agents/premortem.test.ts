import { describe, expect, test } from "bun:test";
import { upsertIndexedItem } from "../index/item-store.ts";
import { seedEpicWithServices } from "../premortem/cohort.test-helpers.ts";
import { upsertTheme } from "../premortem/theme-store.ts";
import { runPremortem } from "./premortem.ts";
import {
  BILLING_MAP,
  ctx,
  ctxMapped,
  DAY_MS,
  makeDb,
  NOW,
  seedChildlessEpic,
} from "./testing/premortem.test-helpers.ts";

describe("runPremortem", () => {
  test("a resolved epic with a comparable cohort produces all four lanes", async () => {
    const db = makeDb();
    seedEpicWithServices(db, {
      key: "PROJ-120",
      services: ["acme/billing-api"],
      resolvedAtMs: NOW - 10 * DAY_MS,
      createdAtMs: NOW - 20 * DAY_MS,
    });
    for (let i = 0; i < 3; i++) {
      seedEpicWithServices(db, {
        key: `HIST-${String(i)}`,
        services: ["acme/billing-api"],
        resolvedAtMs: NOW - (30 + i) * DAY_MS,
        createdAtMs: NOW - (60 + i) * DAY_MS,
      });
    }
    upsertTheme(db, {
      service: "acme/billing-api",
      label: "rate limit exhaustion",
      nowMs: NOW,
      evidence: [{ itemId: "jira:HIST-0", evidenceKey: "jira:HIST-0", label: "HIST-0" }],
    });

    const brief = await runPremortem({ epicRef: "PROJ-120" }, ctxMapped(db, BILLING_MAP));

    expect(brief.kind).toBe("premortem");
    expect(brief.epic?.key).toBe("PROJ-120");
    expect(brief.services).toEqual(["acme/billing-api"]);
    expect(brief.cohort.members.length).toBeGreaterThan(0);
    expect(brief.risks).toHaveLength(5);
    expect(brief.themes.length).toBeGreaterThan(0);
    // One incident watcher and one deploy-failure watcher for the one mapped service.
    expect(brief.watchers.map((w) => [w.riskKind, w.state, w.service])).toEqual([
      ["incident_coupling", "created", "acme/billing-api"],
      ["deploy_failure", "created", "acme/billing-api"],
    ]);
  });

  test("no children and no --service names the company-managed cause", async () => {
    const db = makeDb();
    seedChildlessEpic(db, "PROJ-1", NOW - 2 * DAY_MS);

    const brief = await runPremortem({ epicRef: "PROJ-1" }, ctx(db));

    expect(brief.epic?.key).toBe("PROJ-1");
    expect(brief.services).toEqual([]);
    expect(brief.cohort.members).toEqual([]);
    expect(brief.risks).toEqual([]);
    expect(
      brief.gaps.some(
        (g) => g.detail.includes("company-managed") && g.detail.includes("parent_key"),
      ),
    ).toBe(true);
  });

  test("an unsupported tracker prefix gives the foreign-tracker brief without touching the database", async () => {
    const db = makeDb();

    const brief = await runPremortem({ epicRef: "asana:ABC-120" }, ctx(db));

    expect(brief.epic).toBeNull();
    expect(brief.services).toEqual([]);
    expect(
      brief.gaps.some(
        (g) =>
          g.detail.includes("is not a supported tracker reference") &&
          g.detail.includes(
            "pre-mortem covers Jira epics, Linear projects, monday.com parent items and Azure DevOps epics",
          ),
      ),
    ).toBe(true);
  });

  test("an indexed non-Epic issue type states what was checked, not a false not-found claim", async () => {
    const db = makeDb();
    upsertIndexedItem(db, {
      service: "jira",
      type: "issue",
      externalId: "PROJ-900",
      title: "PROJ-900 title",
      metadata: { issue_type: "Épica" },
      modifiedAt: NOW,
      syncedAt: NOW,
    });

    let thrown: unknown;
    try {
      await runPremortem({ epicRef: "PROJ-900" }, ctx(db));
    } catch (err) {
      thrown = err;
    }
    expect(String(thrown)).toContain("Épica");
    expect(String(thrown)).not.toContain("was not found");
  });

  test("an indexed item with no recorded issue type at all states that, not a false not-found claim", async () => {
    const db = makeDb();
    upsertIndexedItem(db, {
      service: "jira",
      type: "issue",
      externalId: "PROJ-901",
      title: "PROJ-901 title",
      metadata: {},
      modifiedAt: NOW,
      syncedAt: NOW,
    });

    let thrown: unknown;
    try {
      await runPremortem({ epicRef: "PROJ-901" }, ctx(db));
    } catch (err) {
      thrown = err;
    }
    expect(String(thrown)).toContain("no recorded issue type");
    expect(String(thrown)).not.toContain("was not found");
  });

  test("children exist but none resolve to a merged PR names the count, not the company-managed cause", async () => {
    const db = makeDb();
    upsertIndexedItem(db, {
      service: "jira",
      type: "issue",
      externalId: "PROJ-910",
      title: "epic",
      metadata: {
        issue_type: "Epic",
        status_category: "in_progress",
        created_at_ms: NOW - 5 * DAY_MS,
      },
      modifiedAt: NOW - 5 * DAY_MS,
      syncedAt: NOW - 5 * DAY_MS,
    });
    // A real `parent_key` child — but no graph entity / `resolves` edge at
    // all, so it never resolves to a service (distinct from the
    // zero-children/company-managed path).
    upsertIndexedItem(db, {
      service: "jira",
      type: "issue",
      externalId: "PROJ-910-C0",
      title: "child",
      metadata: { parent_key: "PROJ-910" },
      modifiedAt: NOW,
      syncedAt: NOW,
    });

    const brief = await runPremortem({ epicRef: "PROJ-910" }, ctx(db));

    expect(brief.services).toEqual([]);
    expect(
      brief.gaps.some(
        (g) =>
          g.detail.includes("has 1 child item(s)") && g.detail.includes("none resolve to a merged"),
      ),
    ).toBe(true);
    // Not the zero-children gap's specific phrasing — the ALWAYS-present
    // unconditional Jira-only gap also mentions "company-managed" in passing,
    // so this checks the distinguishing clause `noChildrenDetail` alone uses.
    expect(brief.gaps.some((g) => g.detail.includes("has no `parent_key` children"))).toBe(false);
  });

  test("services known but no comparable epics closed yields a named gap, never a fallback cohort", async () => {
    const db = makeDb();
    seedEpicWithServices(db, {
      key: "PROJ-300",
      services: ["acme/lonely-service"],
      resolvedAtMs: NOW - 5 * DAY_MS,
      createdAtMs: NOW - 15 * DAY_MS,
    });
    // An epic in the SAME "project" prefix but touching a DIFFERENT service —
    // present to prove the empty-cohort path does not fall back to "other
    // epics in this project" once services are known but unmatched.
    seedEpicWithServices(db, {
      key: "PROJ-301",
      services: ["acme/unrelated"],
      resolvedAtMs: NOW - 40 * DAY_MS,
    });

    const brief = await runPremortem({ epicRef: "PROJ-300" }, ctx(db));

    expect(brief.services).toEqual(["acme/lonely-service"]);
    expect(brief.cohort.members).toEqual([]);
    expect(brief.risks).toEqual([]);
    expect(
      brief.gaps.some(
        (g) =>
          g.detail.includes("No past epics touching") && g.detail.includes("acme/lonely-service"),
      ),
    ).toBe(true);
  });

  test("a themes-absent brief still carries all five structural risks, and names all five hedged causes", async () => {
    const db = makeDb();
    seedEpicWithServices(db, {
      key: "PROJ-400",
      services: ["acme/payments"],
      resolvedAtMs: NOW - 5 * DAY_MS,
      createdAtMs: NOW - 15 * DAY_MS,
    });
    seedEpicWithServices(db, {
      key: "HIST-400",
      services: ["acme/payments"],
      resolvedAtMs: NOW - 40 * DAY_MS,
      createdAtMs: NOW - 70 * DAY_MS,
    });
    // No `upsertTheme` call at all.

    const brief = await runPremortem({ epicRef: "PROJ-400" }, ctx(db));

    expect(brief.risks).toHaveLength(5);
    expect(brief.themes).toEqual([]);
    const themeGap = brief.gaps.find((g) => g.detail.includes("has not run yet"));
    expect(themeGap).toBeDefined();
    expect(themeGap?.detail).toContain("[premortem].enabled = false");
    expect(themeGap?.detail).toContain("[premortem].use_llm = false");
    expect(themeGap?.detail).toContain("no local LLM was reachable");
    expect(themeGap?.detail).toContain("demoted");
    // The real Task 5 CLI shape (`nimbus pre-mortem <epic-ref> --refresh`),
    // not a `nimbus premortem` command that will never exist.
    expect(themeGap?.remediation).toContain("nimbus pre-mortem PROJ-400 --refresh");
  });

  test("all four unconditional statements are present in every brief shape", async () => {
    const db = makeDb();
    seedChildlessEpic(db, "PROJ-500", NOW - 2 * DAY_MS);
    seedEpicWithServices(db, {
      key: "PROJ-501",
      services: ["acme/checkout"],
      resolvedAtMs: NOW - 5 * DAY_MS,
      createdAtMs: NOW - 15 * DAY_MS,
    });
    seedEpicWithServices(db, {
      key: "HIST-501",
      services: ["acme/checkout"],
      resolvedAtMs: NOW - 40 * DAY_MS,
      createdAtMs: NOW - 70 * DAY_MS,
    });

    const foreignBrief = await runPremortem({ epicRef: "asana:X-1" }, ctx(db));
    const noChildrenBrief = await runPremortem({ epicRef: "PROJ-500" }, ctx(db));
    const fullBrief = await runPremortem({ epicRef: "PROJ-501" }, ctx(db));

    // All FOUR, individually — a mutation deleting 3 of the 4 must fail this,
    // unlike checking a single shared substring across them.
    const shared = [
      "are correlations, not causes",
      "Theme confidence tops out at 0.86",
      "Deploy failure is a watcher condition kind",
    ];
    // The third statement is per tracker: a Jira brief and the foreign-tracker brief each say what
    // pre-mortem covers, in their own words.
    const cases: Array<[typeof fullBrief, string]> = [
      [
        foreignBrief,
        "Pre-mortem covers Jira epics, Linear projects, monday.com parent items and Azure DevOps epics only",
      ],
      [noChildrenBrief, "Pre-mortem for a Jira epic traces only"],
      [fullBrief, "Pre-mortem for a Jira epic traces only"],
    ];
    for (const [brief, coverage] of cases) {
      for (const statement of [...shared, coverage]) {
        expect(brief.gaps.some((g) => g.detail.includes(statement))).toBe(true);
      }
    }

    // The deploy note must not claim the old, now-false cause (no graph entity at annotation time)
    // and must say what a deploy-failure watcher can and cannot match.
    const deployNote = fullBrief.gaps.find((g) =>
      g.detail.includes("Deploy failure is a watcher condition kind"),
    );
    expect(deployNote?.detail).not.toContain("creates no `deployment` graph entity");
    expect(deployNote?.detail).toContain("POST /v1/deployments");
    expect(deployNote?.detail).toContain("matches nothing");
  });

  test("--service overrides derivation entirely, not merges with it", async () => {
    const db = makeDb();
    // Derivation would normally yield ["acme/other-service"].
    seedEpicWithServices(db, {
      key: "PROJ-200",
      services: ["acme/other-service"],
      resolvedAtMs: NOW - 5 * DAY_MS,
      createdAtMs: NOW - 15 * DAY_MS,
    });
    seedEpicWithServices(db, {
      key: "HIST-200",
      services: ["acme/billing-api"],
      resolvedAtMs: NOW - 40 * DAY_MS,
      createdAtMs: NOW - 70 * DAY_MS,
    });

    const brief = await runPremortem(
      { epicRef: "PROJ-200", serviceOverrides: ["acme/billing-api"] },
      ctx(db),
    );

    expect(brief.services).toEqual(["acme/billing-api"]);
    expect(brief.query.serviceOverrides).toEqual(["acme/billing-api"]);
    // The override cohort ran off the overridden service, not the derived one.
    expect(brief.cohort.members.some((m) => m.key === "HIST-200")).toBe(true);
  });

  test("an unresolvable Jira ref throws rather than returning a partial brief", async () => {
    const db = makeDb();
    await expect(runPremortem({ epicRef: "PROJ-9999" }, ctx(db))).rejects.toThrow(/not found/);
  });

  test("a target epic with no recorded creation date names THAT, not 'brand new'", async () => {
    const db = makeDb();
    // No createdAtMs at all — `seedEpicWithServices` leaves `created_at_ms`
    // absent from the target's own metadata.
    seedEpicWithServices(db, {
      key: "PROJ-770",
      services: ["acme/nocreated"],
      resolvedAtMs: NOW - 5 * DAY_MS,
    });
    seedEpicWithServices(db, {
      key: "HIST-770",
      services: ["acme/nocreated"],
      resolvedAtMs: NOW - 40 * DAY_MS,
      createdAtMs: NOW - 70 * DAY_MS,
    });

    const brief = await runPremortem({ epicRef: "PROJ-770" }, ctx(db));

    const cycleTime = brief.risks.find((r) => r.kind === "cycle_time");
    // `expectationOnly` stays true — the figure genuinely is not a comparison — but the SENTENCE
    // must not let the reader infer a young epic. The previous behaviour defaulted the missing
    // date to `now`, producing an age of ~0 and a `(expectation)` label whose only available
    // explanation was "this epic is brand new". The epic's age is unknown, not zero.
    expect(cycleTime?.expectationOnly).toBe(true);
    expect(cycleTime?.summary).toContain("no recorded creation date");
    expect(cycleTime?.summary).toContain("not a young epic");
    // The cohort median is still measurable and still reported.
    expect(cycleTime?.value).not.toBeNull();
    // And it must NOT claim an elapsed-days comparison it could not make.
    expect(cycleTime?.summary).not.toMatch(/days elapsed so far/);
  });

  test("a genuinely young epic still reads as a young epic", async () => {
    // Discriminates the test above: `expectationOnly` alone cannot tell the two apart, which is
    // precisely why the old test passed while the message was wrong.
    const db = makeDb();
    seedEpicWithServices(db, {
      key: "PROJ-771",
      services: ["acme/young"],
      resolvedAtMs: NOW - 5 * DAY_MS,
      createdAtMs: NOW - 1_000,
    });
    seedEpicWithServices(db, {
      key: "HIST-771",
      services: ["acme/young"],
      resolvedAtMs: NOW - 40 * DAY_MS,
      createdAtMs: NOW - 70 * DAY_MS,
    });

    const brief = await runPremortem({ epicRef: "PROJ-771" }, ctx(db));

    const cycleTime = brief.risks.find((r) => r.kind === "cycle_time");
    expect(cycleTime?.expectationOnly).toBe(true);
    expect(cycleTime?.summary).not.toContain("no recorded creation date");
  });
});
