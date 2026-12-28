import { describe, expect, test } from "bun:test";
import {
  changeLine,
  doraMetricText,
  EXCELLENCE_SECURITY_REFUSAL,
  incidentLine,
  SECURITY_WITHHELD_TEXT,
  securityLaneText,
  securityLine,
} from "./excellence-disclosures.ts";

describe("doraMetricText", () => {
  const metric = { name: "m", gap: null };
  test("reads each unit", () => {
    expect(doraMetricText({ ...metric, value: 5400, unit: "seconds_median" })).toBe(
      "m: 1.5 h median",
    );
    expect(doraMetricText({ ...metric, value: 0.25, unit: "ratio" })).toBe("m: 25%");
    expect(doraMetricText({ ...metric, value: 1 / 3, unit: "deploys_per_day" })).toBe(
      "m: 0.33 per day",
    );
    expect(doraMetricText({ ...metric, value: 2, unit: "items" })).toBe("m: 2 items");
  });

  test("keeps a gap beside a value and never reads an absent value as zero", () => {
    expect(doraMetricText({ name: "m", value: 1, unit: "items", gap: "partial" })).toBe(
      "m: 1 items (partial)",
    );
    expect(doraMetricText({ name: "m", value: null, unit: "ratio", gap: null })).toBe(
      "m: not measured (no data)",
    );
    expect(doraMetricText({ name: "m", value: null, unit: "ratio", gap: "no deploys" })).toBe(
      "m: not measured (no deploys)",
    );
  });
});

describe("changeLine", () => {
  test("keeps each half's gap and names an unmeasured half", () => {
    const row = { id: "s", kind: "active", total: 1 } as const;
    expect(changeLine({ ...row, prs: null, prGap: null, deploys: 2, deployGap: "stale" })).toBe(
      "s — merged PRs not measured (no data), 2 deploys (stale)",
    );
    expect(changeLine({ ...row, prs: 1, prGap: null, deploys: null, deployGap: "no source" })).toBe(
      "s — 1 merged PRs, deploys not measured (no source)",
    );
  });
});

describe("incidentLine", () => {
  test("says why a count is missing or partial", () => {
    expect(incidentLine({ id: "s", kind: "no_bindings" })).toBe("s — no incident bindings");
    expect(incidentLine({ id: "s", kind: "unsynced", sources: ["pagerduty", "jsm"] })).toBe(
      "s — pagerduty, jsm not synced",
    );
    expect(incidentLine({ id: "s", kind: "no_data", unsynced: ["jsm"] })).toBe(
      "s — no incident records yet (the incident engine has assembled none) (jsm not synced)",
    );
    const count = { id: "s", kind: "count", open: 3 } as const;
    expect(incidentLine({ ...count, capped: false, unknown: 0, unsynced: [] })).toBe("s — 3 open");
    expect(incidentLine({ ...count, capped: true, unknown: 2, unsynced: ["jsm"] })).toBe(
      "s — 200+ open, 2 of unknown status (jsm not synced)",
    );
  });
});

describe("securityLine", () => {
  test("never reads a service without scanner data as clean", () => {
    expect(securityLine({ id: "s", kind: "no_repos" })).toContain("binds no forge repository");
    expect(securityLine({ id: "s", kind: "no_scanner_data" })).toContain("no scanner data");
  });

  test("adds the oldest critical, the uncovered repositories and the sharing services", () => {
    const counts = { id: "s", kind: "counts", critical: 1, high: 2 } as const;
    expect(securityLine({ ...counts, oldestCritical: null, shared: [], uncoveredRepos: [] })).toBe(
      "s — 1 critical, 2 high open",
    );
    expect(
      securityLine({
        ...counts,
        oldestCritical: { firstSeenMs: 0, label: "CVE-1" },
        uncoveredRepos: ["o/a"],
        shared: ["t"],
      }),
    ).toBe(
      "s — 1 critical, 2 high open; oldest critical first seen 1970-01-01: CVE-1; no scanner data for o/a; repository shared with t",
    );
  });

  test("a withheld lane reads differently from a failed one", () => {
    expect(securityLaneText(EXCELLENCE_SECURITY_REFUSAL)).toBe(SECURITY_WITHHELD_TEXT);
    expect(securityLaneText("disk error")).toBe("security could not be computed: disk error");
  });
});
