import { describe, expect, test } from "bun:test";

import { projectSecurityFinding } from "../security/findings/projections.ts";
import { mapSemgrepFindingToItem, type SemgrepMappedRow } from "./semgrep-finding-mapping.ts";

const CTX = { deploymentSlug: "acme", syncedAt: 1_000 };

/** The shape Semgrep's findings API returns: `id` is an int64, a JSON number. */
const API_FINDING = {
  id: 12345,
  syntactic_id: "syn-abc",
  rule_name: "python.lang.security.eval",
  rule_message: "eval() is dangerous",
  severity: "high",
  status: "open",
  triage_state: "untriaged",
};

function mapped(raw: unknown): SemgrepMappedRow {
  const row = mapSemgrepFindingToItem(raw, CTX);
  if (row === null) throw new Error("expected a mapped row");
  return row;
}

function findingIdOf(id: unknown): unknown {
  return mapped({ ...API_FINDING, id }).metadata["finding_id"];
}

describe("semgrep finding mapping: the finding id a triage call needs", () => {
  test("a numeric id is kept as finding_id", () => {
    expect(findingIdOf(12345)).toBe(12345);
  });

  test("a digit-string id is kept as its number", () => {
    expect(findingIdOf("42")).toBe(42);
  });

  test("no usable integer id means finding_id null", () => {
    for (const bad of [
      1.5,
      0,
      -1,
      Number.MAX_SAFE_INTEGER + 2,
      "9007199254740993",
      "4a",
      "-3",
      null,
    ]) {
      expect(findingIdOf(bad)).toBeNull();
    }
  });

  test("issue_type is sast: the sync reads SAST findings only", () => {
    expect(mapped(API_FINDING).metadata["issue_type"]).toBe("sast");
  });
});

describe("semgrep finding mapping: externalId is unchanged for both id shapes", () => {
  test("a string id is the externalId", () => {
    expect(mapped({ ...API_FINDING, id: "42" }).externalId).toBe("42");
  });

  test("a numeric id with a syntactic_id keys by syntactic_id, as before", () => {
    expect(mapped(API_FINDING).externalId).toBe("syn-abc");
  });

  test("a numeric id and no syntactic_id is kept, keyed by the id as a decimal string", () => {
    const { syntactic_id: _drop, ...noSyntactic } = API_FINDING;
    const row = mapped(noSyntactic);
    expect(row.externalId).toBe("12345");
    expect(row.metadata["finding_id"]).toBe(12345);
  });

  test("a non-integer numeric id and no syntactic_id is still dropped", () => {
    const { syntactic_id: _drop, ...noSyntactic } = API_FINDING;
    expect(mapSemgrepFindingToItem({ ...noSyntactic, id: 1.5 }, CTX)).toBeNull();
  });
});

describe("semgrep finding mapping: the API's documented status and triage values", () => {
  test("every documented status maps (none to null)", () => {
    for (const s of ["open", "fixed", "ignored", "reviewing", "fixing", "provisionally_ignored"]) {
      expect(mapped({ ...API_FINDING, status: s }).metadata["status"]).toBe(s);
    }
    expect(mapped({ ...API_FINDING, status: "removed" }).metadata["status"]).toBe("removed");
  });

  test("every documented triage_state maps (none to null), and the old ones are kept", () => {
    for (const t of [
      "untriaged",
      "ignored",
      "reopened",
      "reviewing",
      "fixing",
      "provisionally_ignored",
      "triaged",
      "muted",
    ]) {
      expect(mapped({ ...API_FINDING, triage_state: t }).metadata["triage_state"]).toBe(t);
    }
  });

  test("an undocumented status still maps to null", () => {
    expect(mapped({ ...API_FINDING, status: "bogus" }).metadata["status"]).toBeNull();
  });
});

describe("semgrep finding mapping: projected status", () => {
  function projectedStatus(status: string, triage = "untriaged") {
    const row = mapped({ ...API_FINDING, status, triage_state: triage });
    return projectSecurityFinding({
      service: row.service,
      type: row.type,
      externalId: row.externalId,
      metadata: row.metadata,
    })?.status;
  }

  test("a finding whose status is ignored projects as suppressed", () => {
    expect(projectedStatus("ignored", "ignored")).toBe("suppressed");
  });

  test("reviewing and fixing stay open; provisionally_ignored is suppressed", () => {
    expect(projectedStatus("reviewing", "reviewing")).toBe("open");
    expect(projectedStatus("fixing", "fixing")).toBe("open");
    expect(projectedStatus("provisionally_ignored", "provisionally_ignored")).toBe("suppressed");
    expect(projectedStatus("open", "reopened")).toBe("open");
  });
});
