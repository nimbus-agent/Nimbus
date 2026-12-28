import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import { AnnotateError, annotateDeployment } from "./annotate.ts";
import { computeDeploymentExternalId } from "./external-id.ts";
import type { DeploymentAnnotateInput } from "./types.ts";

const NOW = Date.UTC(2026, 10, 16, 9, 0);
const DAY = 86_400_000;

let db: Database;
beforeEach(() => {
  db = openMigratedMemoryDb();
});
afterEach(() => db.close());

const base: DeploymentAnnotateInput = {
  service: "checkout",
  provider: "github-actions",
  environment: "prod",
  sha: "ABCDEF1234567",
  ref: "refs/heads/main",
  status: "success",
  started_at_ms: NOW - 60_000,
};

/** The field an input is refused on, or undefined when it is accepted. */
function refusedField(over: Record<string, unknown>): string | undefined {
  try {
    annotateDeployment(db, { ...base, ...over } as DeploymentAnnotateInput, NOW);
    return undefined;
  } catch (err) {
    if (err instanceof AnnotateError) return err.field;
    throw err;
  }
}

describe("annotateDeployment — refusals", () => {
  const cases: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ["service", { service: "" }],
    ["service", { service: 7 }],
    ["service", { service: "a".repeat(65) }],
    ["service", { service: "Has Space" }],
    ["provider", { provider: "travis" }],
    ["environment", { environment: "" }],
    ["environment", { environment: "e".repeat(33) }],
    ["environment", { environment: "Prod!" }],
    ["sha", { sha: "xyz" }],
    ["sha", { sha: 12345678 }],
    ["ref", { ref: "" }],
    ["ref", { ref: "r".repeat(257) }],
    ["status", { status: "skipped" }],
    ["started_at_ms", { started_at_ms: 1.5 }],
    ["started_at_ms", { started_at_ms: Number.NaN }],
    ["started_at_ms", { started_at_ms: NOW - 366 * DAY }],
    ["started_at_ms", { started_at_ms: NOW + 3_600_001 }],
    ["finished_at_ms", { finished_at_ms: 1.5 }],
    ["finished_at_ms", { finished_at_ms: NOW - 120_000 }],
    ["finished_at_ms", { finished_at_ms: NOW + 3_600_001 }],
    ["workflow_url", { workflow_url: "ftp://ci.example.com/run/1" }],
    ["workflow_url", { workflow_url: 3 }],
    ["workflow_url", { workflow_url: `https://ci.example.com/${"a".repeat(2048)}` }],
    ["run_id", { run_id: "r".repeat(65) }],
    ["run_id", { run_id: 9 }],
    ["job_id", { job_id: "j".repeat(65) }],
    ["job_id", { job_id: 9 }],
  ];
  test.each(cases)("refuses on %s: %o", (field, over) => {
    expect(refusedField(over)).toBe(field);
    expect(db.query("SELECT COUNT(*) AS n FROM deployment_items").get()).toEqual({ n: 0 });
  });
});

describe("annotateDeployment — stored row", () => {
  test("lower-cases the sha, records the run, and reports a repeat as not new", () => {
    const input = {
      ...base,
      finished_at_ms: NOW,
      workflow_url: "https://ci.example.com/run/1",
      run_id: "1",
      job_id: "2",
    };
    const first = annotateDeployment(db, input, NOW);
    const again = annotateDeployment(db, input, NOW);
    expect(first).toMatchObject({ is_new: true, dora_eligible: true, service: "checkout" });
    expect(first.external_id).toBe("github-actions:run-1:job-2");
    expect(again.is_new).toBe(false);
    expect(db.query("SELECT sha, finished_at_ms FROM deployment_items").all()).toEqual([
      { sha: "abcdef1234567", finished_at_ms: NOW },
    ]);
  });

  test("a success or a failure in a deploy environment counts for DORA", () => {
    expect(annotateDeployment(db, { ...base, status: "failure" }, NOW).dora_eligible).toBe(true);
    expect(annotateDeployment(db, { ...base, status: "in_progress" }, NOW).dora_eligible).toBe(
      false,
    );
    const staging = { ...base, environment: "staging" };
    expect(annotateDeployment(db, staging, NOW).dora_eligible).toBe(false);
    expect(
      annotateDeployment(db, staging, NOW, { deployEnvironmentsFor: () => ["staging"] })
        .dora_eligible,
    ).toBe(true);
  });
});

describe("computeDeploymentExternalId", () => {
  test("prefers run and job, then run alone, then service, environment and sha", () => {
    expect(computeDeploymentExternalId({ ...base, run_id: "1", job_id: "2" })).toBe(
      "github-actions:run-1:job-2",
    );
    expect(computeDeploymentExternalId({ ...base, run_id: "1", job_id: "" })).toBe(
      "github-actions:run-1",
    );
    expect(computeDeploymentExternalId({ ...base, run_id: "", job_id: "2" })).toBe(
      "checkout:prod:ABCDEF1234567",
    );
  });
});
