import { expect, test } from "bun:test";

import { buildRecord } from "./__fixtures__/record-builder.ts";
import type { AlsoReportedLane } from "./incident-record-types.ts";
import { citedServicesOf, recordHash } from "./record-provenance.ts";

const lane: AlsoReportedLane = {
  total: 1,
  items: [
    {
      id: "prometheus:a",
      service: "prometheus",
      title: "HighLatency",
      url: null,
      severity: "critical",
      openedAtMs: 1_000_000,
      record: "joined",
      rule: "same_service_30m",
    },
  ],
};

test("a record stored before other tools were listed keeps its hash, so it gets no new version", () => {
  expect(recordHash({ ...buildRecord(), engine: 2 })).toBe(
    "27e34989f1878f84f896c97d02912fa19718a0a94b9022c513a29de6abbd66e0",
  );
});

test("a listed alert is part of the facts, and its tool is cited", () => {
  const record = { ...buildRecord(), alsoReported: lane };
  expect(recordHash(record)).not.toBe(recordHash(buildRecord()));
  expect(citedServicesOf(record)).toEqual(["pagerduty", "prometheus"]);
  expect(citedServicesOf(buildRecord())).toEqual(["pagerduty"]);
});
