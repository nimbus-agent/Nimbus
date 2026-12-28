import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { githubActionsRunMetadata } from "../connectors/github-actions-sync.ts";
import { emitChangelogBrief } from "./changelog.ts";
import { DAY, emptyDb, serviceConfig } from "./testing/changelog.test-helpers.ts";

/**
 * A successful CI run inside the `emitChangelogBrief` window.
 *
 * Timed off `Date.now()`, not this file's fixed `NOW`: the emitter reads the real clock, so a
 * row placed relative to `NOW` would sit decades outside the window it computes.
 */
function insertCiRun(db: Database, row: { id: string; title: string; repo: string }): void {
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, url, modified_at, metadata, synced_at)
     VALUES (?, 'github_actions', 'ci_run', ?, ?, NULL, ?, ?, ?)`,
    [
      row.id,
      row.id,
      row.title,
      Date.now() - DAY,
      JSON.stringify(
        githubActionsRunMetadata(
          row.repo,
          { id: 1, name: row.title, status: "completed", conclusion: "success" },
          Date.now(),
        ),
      ),
      Date.now(),
    ],
  );
}

describe("emitChangelogBrief", () => {
  /**
   * The emit is fire-and-forget, so the test must wait for the notification rather than for a
   * duration. A `setTimeout` here would be a wall-clock assumption on a CI runner that is
   * 13-18x slower than a dev machine at temp-dir SQLite work — the largest single source of
   * cross-platform flakes in this repo. The notify callback IS the completion signal.
   */
  function captureBriefReady(): {
    notify: (method: string, params: unknown) => void;
    ready: Promise<{ method: string; params: unknown }>;
  } {
    let resolve: (v: { method: string; params: unknown }) => void = () => {};
    const ready = new Promise<{ method: string; params: unknown }>((r) => {
      resolve = r;
    });
    return {
      notify: (method, params) => {
        // `briefError` resolves it too: a rejected build must fail the assertion below with the
        // error it carries, not by timing out with no explanation.
        if (method.startsWith("changelog.brief")) resolve({ method, params });
      },
      ready,
    };
  }

  test("emits changelog.briefReady with markdown and the typed findings", async () => {
    const cap = captureBriefReady();
    await emitChangelogBrief({
      db: emptyDb(),
      sessionId: "s1",
      lookbackMs: 7 * DAY,
      service: null,
      serviceConfigs: [],
      notify: cap.notify,
    });
    const ready = await cap.ready;
    expect(ready.method).toBe("changelog.briefReady");
    const params = ready.params as { brief: string; findings: { kind: string } };
    expect(params.findings.kind).toBe("changelog");
    expect(params.brief).toContain("## Merged Pull Requests");
  });

  test("an unconfigured --service still scopes, using the default deploy pattern", async () => {
    const cap = captureBriefReady();
    await emitChangelogBrief({
      db: emptyDb(),
      sessionId: "s2",
      lookbackMs: 7 * DAY,
      service: "not-in-config",
      serviceConfigs: [],
      notify: cap.notify,
    });
    const ready = await cap.ready;
    expect(ready.method).toBe("changelog.briefReady");
    const params = ready.params as { findings: { query: { service: string | null } } };
    expect(params.findings.query.service).toBe("not-in-config");
  });

  test("a synthesis rewrite keeps the Gaps section and the preamble disclosure", async () => {
    // The whole I31 chain for this kind, end to end: the model never sees `## Gaps` (it is
    // withheld and re-attached verbatim), and a rewrite that drops the interleaved preamble
    // sentence is discarded by the contract guard rather than shipped.
    const cap = captureBriefReady();
    let promptSeen = "";
    await emitChangelogBrief({
      db: emptyDb(),
      sessionId: "s4",
      lookbackMs: 7 * DAY,
      service: null,
      serviceConfigs: [],
      notify: cap.notify,
      runner: {
        run: async (prompt: string) => {
          promptSeen = prompt;
          return {
            ok: true,
            markdown: "# Changelog\n\nA quiet week.\n\n## Deployments\n\n_None._\n",
            model: "fake",
            remote: false,
          };
        },
      },
    });
    const ready = await cap.ready;
    expect(ready.method).toBe("changelog.briefReady");
    const params = ready.params as {
      brief: string;
      synthesis: { attempted: boolean; used?: boolean; reason?: string };
    };
    // The prompt's deterministic template half carries no Gaps section (the typed findings JSON
    // still lists the gap notes, so the prose cannot contradict them).
    expect(promptSeen).toContain("Deterministic fallback rendering");
    expect(promptSeen.split("Deterministic fallback rendering")[1]).not.toContain("## Gaps");
    // The rewrite dropped the preamble disclosure, so it is discarded, not shipped.
    expect(params.synthesis.used).toBe(false);
    expect(params.synthesis.reason).toBe("contract_violation");
    expect(params.brief).toContain("## Gaps");
  });

  test("a configured --service uses that service's own deploy pattern", async () => {
    // Previously this asserted only `query.service === "payments"` — byte-identical to the
    // unconfigured-service test above it, and true whichever pattern `resolveDeployPattern`
    // handed the builder. The run below is titled so that ONLY the configured pattern can
    // match it: `Release to prod` fails `^[Dd]eploy` (the project default), so its presence
    // is evidence the service's own `deployWorkflowPattern` reached the query.
    const db = emptyDb();
    insertCiRun(db, { id: "gha:77", title: "Release to prod", repo: "org/payments" });

    const cap = captureBriefReady();
    await emitChangelogBrief({
      db,
      sessionId: "s3",
      lookbackMs: 7 * DAY,
      service: "payments",
      serviceConfigs: [serviceConfig({ deployWorkflowPattern: /^Release/ })],
      notify: cap.notify,
    });
    const ready = await cap.ready;
    expect(ready.method).toBe("changelog.briefReady");
    const params = ready.params as {
      brief: string;
      findings: { query: { service: string | null }; counts: { deployments: number } };
    };
    expect(params.findings.query.service).toBe("payments");
    expect(params.findings.counts.deployments).toBe(1);
    expect(params.brief).toContain("Release to prod");
  });

  test("the same run is NOT a deployment under the default pattern", async () => {
    // The negative half, without which the test above passes for a lane that ignores the
    // pattern entirely and returns every successful `ci_run`.
    const db = emptyDb();
    insertCiRun(db, { id: "gha:77", title: "Release to prod", repo: "org/payments" });

    const cap = captureBriefReady();
    await emitChangelogBrief({
      db,
      sessionId: "s5",
      lookbackMs: 7 * DAY,
      service: "payments",
      serviceConfigs: [serviceConfig()],
      notify: cap.notify,
    });
    const ready = await cap.ready;
    const params = ready.params as {
      brief: string;
      findings: { counts: { deployments: number } };
    };
    expect(params.findings.counts.deployments).toBe(0);
    expect(params.brief).not.toContain("Release to prod");
  });
});
