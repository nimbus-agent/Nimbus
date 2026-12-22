import { describe, expect, test } from "bun:test";
import {
  ALL_HEALTH_STATUSES,
  annotationsFor,
  BROKEN_HEADING,
  classifyProvenanceOutcome,
  HEALTH_STATUS_CATALOGUE_COMPLETE,
  HEALTHY_HEADING,
  type HealthRow,
  SCHEDULED_HEADING,
  severityOf,
  summarize,
} from "./check-secret-health.ts";

describe("summarize with the new row kinds", () => {
  test("missing-provenance and source-mismatch are hard failures", () => {
    for (const status of ["missing-provenance", "source-mismatch"] as const) {
      const rows: HealthRow[] = [
        { name: "@nimbus-dev/sdk", kind: "provenance", status, detail: "latest" },
      ];
      expect(summarize(rows).hasHardFailure).toBe(true);
    }
  });

  test("provenance indeterminate warns but does not hard-fail", () => {
    const rows: HealthRow[] = [
      { name: "@nimbus-dev/sdk", kind: "provenance", status: "indeterminate", detail: "HTTP 503" },
    ];
    const s = summarize(rows);
    expect(s.hasHardFailure).toBe(false);
    expect(s.hasWarning).toBe(true);
  });

  test("all-clear stays clean", () => {
    const rows: HealthRow[] = [
      { name: "@nimbus-dev/sdk", kind: "provenance", status: "ok", detail: "latest" },
    ];
    const s = summarize(rows);
    expect(s.hasHardFailure).toBe(false);
    expect(s.hasWarning).toBe(false);
  });

  test("an unreported provenance probe (empty status — renamed/skipped step id, or an action that exits before writing output) warns, never closes the issue as healthy (review finding #1 regression guard)", () => {
    const rows: HealthRow[] = [
      {
        name: "@nimbus-dev/sdk",
        kind: "provenance",
        status: classifyProvenanceOutcome(""),
        detail: "latest published version",
      },
    ];
    const s = summarize(rows);
    // This is the exact defect the review caught: `not-configured` sits in
    // neither `hard` nor `warn`, so a silently-unreported probe took the
    // issue-CLOSING branch and posted "All release credentials healthy". A
    // never-reported probe must warn — never a false ok.
    expect(s.hasHardFailure).toBe(false);
    expect(s.hasWarning).toBe(true);
  });
});

describe("summarize with inventory rows", () => {
  test("undocumented is a hard failure", () => {
    const s = summarize([
      { name: "org/X", kind: "inventory", status: "undocumented", detail: "d" },
    ]);
    expect(s.hasHardFailure).toBe(true);
  });

  test("missing is a hard failure", () => {
    const s = summarize([{ name: "org/X", kind: "inventory", status: "missing", detail: "d" }]);
    expect(s.hasHardFailure).toBe(true);
  });

  test("stale, deadline-approaching, visibility-drift and audit-overdue warn but do not fail", () => {
    for (const status of [
      "stale",
      "deadline-approaching",
      "visibility-drift",
      "audit-overdue",
    ] as const) {
      const s = summarize([{ name: "org/X", kind: "inventory", status, detail: "d" }]);
      expect(s.hasHardFailure).toBe(false);
      expect(s.hasWarning).toBe(true);
    }
  });

  test("deadline-critical is a hard failure — the escalated half of the deadline split", () => {
    const s = summarize([
      {
        name: "nimbus-vscode/VSCE_PAT",
        kind: "inventory",
        status: "deadline-critical",
        detail: "d",
      },
    ]);
    expect(s.hasHardFailure).toBe(true);
  });
});

// --- expiring vs dead: the two states this monitor must never conflate ---

describe("severityOf", () => {
  test("a provider-rejected credential is hard — dead is never downgraded", () => {
    expect(severityOf("dead")).toBe("hard");
    expect(severityOf("insufficient")).toBe("hard");
    expect(severityOf("expired")).toBe("hard");
  });

  test("a calendar deadline with runway left is a warning, and with none is hard", () => {
    expect(severityOf("deadline-approaching")).toBe("warn");
    expect(severityOf("deadline-critical")).toBe("hard");
  });

  test("ok and not-configured are healthy; nothing else is", () => {
    expect(severityOf("ok")).toBe("healthy");
    expect(severityOf("not-configured")).toBe("healthy");
    for (const status of ALL_HEALTH_STATUSES) {
      if (status === "ok" || status === "not-configured") continue;
      expect(severityOf(status)).not.toBe("healthy");
    }
  });

  test("every declared status is classified — nothing falls through as silently healthy", () => {
    // `not-configured` sitting in NEITHER the old hard nor warn set is exactly
    // how an unreported provenance probe once took the issue-CLOSING branch.
    // Now classification is total: every status names its own severity.
    for (const status of ALL_HEALTH_STATUSES) {
      expect(["hard", "warn", "healthy"]).toContain(severityOf(status));
    }
  });

  test("the status catalogue covers the whole union (compile-time proof, asserted at runtime)", () => {
    expect(HEALTH_STATUS_CATALOGUE_COMPLETE).toBe(true);
    expect(new Set(ALL_HEALTH_STATUSES).size).toBe(ALL_HEALTH_STATUSES.length);
  });

  test("an unrecognised status fails closed to hard, never to healthy", () => {
    // A value that slipped past the type system (a renamed action output, a
    // hand-built row) must alarm, not vanish into the healthy section.
    // biome-ignore lint/suspicious/noExplicitAny: deliberately bypassing the type system to prove the runtime guard
    expect(severityOf("something-nobody-declared" as any)).toBe("hard");
  });
});

describe("summarize sections", () => {
  const section = (table: string, heading: string): string => {
    const start = table.indexOf(heading);
    if (start < 0) return "";
    const rest = table.slice(start + heading.length);
    const nextHeading = rest.search(/^## /m);
    return nextHeading < 0 ? rest : rest.slice(0, nextHeading);
  };

  const rows: readonly HealthRow[] = [
    { name: "WINGET_PAT", kind: "pat", status: "dead", detail: "the provider REJECTED it" },
    {
      name: "nimbus-vscode/VSCE_PAT",
      kind: "inventory",
      status: "deadline-approaching",
      detail: "hard deadline 2026-09-20 in 53d",
    },
    { name: "org/SONAR_TOKEN", kind: "inventory", status: "ok", detail: "secret last set 10d ago" },
  ];

  test("a dead credential lands in the BROKEN section and a live deadline in the SCHEDULED one", () => {
    const { table } = summarize(rows);
    expect(section(table, BROKEN_HEADING)).toContain("WINGET_PAT");
    expect(section(table, SCHEDULED_HEADING)).toContain("nimbus-vscode/VSCE_PAT");
    expect(section(table, HEALTHY_HEADING)).toContain("org/SONAR_TOKEN");
  });

  test("neither state can appear in the other's section — this is the whole point", () => {
    const { table } = summarize(rows);
    expect(section(table, SCHEDULED_HEADING)).not.toContain("WINGET_PAT");
    expect(section(table, BROKEN_HEADING)).not.toContain("nimbus-vscode/VSCE_PAT");
  });

  test("the two headings differ in words AND in leading glyph, not just in status text", () => {
    expect(BROKEN_HEADING).not.toBe(SCHEDULED_HEADING);
    expect(BROKEN_HEADING).toContain("❌");
    expect(SCHEDULED_HEADING).toContain("🟡");
    expect(SCHEDULED_HEADING.toLowerCase()).toContain("nothing here is broken");
  });

  test("the BROKEN heading is always rendered, so 0 → 1 is visible at a glance", () => {
    const clean = summarize([
      { name: "org/SONAR_TOKEN", kind: "inventory", status: "ok", detail: "fresh" },
    ]);
    expect(clean.table).toContain(BROKEN_HEADING);
    expect(section(clean.table, BROKEN_HEADING)).toContain("_None._");
  });

  test("the headline counts each severity so the summary line alone carries the verdict", () => {
    const { table } = summarize(rows);
    expect(table.split("\n")[0]).toBe("**BROKEN: 1 · scheduled: 1 · healthy: 1**");
  });

  test("the body defines the two vocabularies so no reader has to infer them", () => {
    const { table } = summarize(rows);
    expect(table).toContain("live probe");
    expect(table).toContain("credential-registry.ts");
  });

  test("every row reaches the body exactly once — sectioning can never drop a finding", () => {
    // Bucketing rows into sections introduces a way for a row to vanish that a
    // flat table did not have. A dropped row would be a silent false-negative,
    // so assert the count survives across every status the monitor can emit.
    const all: HealthRow[] = ALL_HEALTH_STATUSES.map((status, i) => ({
      name: `CRED_${i}`,
      kind: "inventory",
      status,
      detail: "d",
    }));
    const { table } = summarize(all);
    for (const row of all) {
      expect(table.split(`| ${row.name} |`)).toHaveLength(2);
    }
  });
});

describe("annotationsFor", () => {
  test("an approaching deadline emits a ::warning:: annotation, never ::error::", () => {
    const [line] = annotationsFor([
      {
        name: "nimbus-vscode/VSCE_PAT",
        kind: "inventory",
        status: "deadline-approaching",
        detail: "hard deadline 2026-09-20 in 53d",
      },
    ]);
    expect(line).toStartWith("::warning ");
    expect(line).toContain("nimbus-vscode/VSCE_PAT");
    expect(line).toContain("deadline-approaching");
  });

  test("a dead credential emits ::error::, so the run's annotation list separates them too", () => {
    const [line] = annotationsFor([
      { name: "WINGET_PAT", kind: "pat", status: "dead", detail: "rejected" },
    ]);
    expect(line).toStartWith("::error ");
  });

  test("healthy rows emit nothing", () => {
    expect(annotationsFor([{ name: "X", kind: "pat", status: "ok", detail: "" }])).toEqual([]);
  });

  test("detail text can never break out of the workflow command", () => {
    // A workflow command is recognised only at the START of a line, so the
    // property that matters is that no interpolated text can begin a new one:
    // every CR/LF must be encoded. (A bare `::` mid-message is inert once that
    // holds — the runner does not re-scan within a line.) Registry notes are
    // ours, but secret NAMES arrive from the GitHub API, so escape always.
    const lines = annotationsFor([
      {
        name: "EVIL\n::error::spoofed",
        kind: "inventory",
        status: "undocumented",
        detail: "100% broken\r\nsecond line",
      },
    ]);
    expect(lines).toHaveLength(1);
    const line = lines[0] ?? "";
    expect(line.split(/\r|\n/)).toHaveLength(1);
    // Exactly one command is emitted: the one this function intended.
    expect(line.split(/^::/gm)).toHaveLength(2);
    expect(line).toStartWith("::error ");
    expect(line).toContain("%0A");
    expect(line).toContain("%0D");
    expect(line).toContain("%25");
  });
});
