import { describe, expect, test } from "bun:test";

import {
  harness,
  inc,
  isIncidentList,
  KEY,
  occurrence,
  page,
  recordingFetch,
  runSync,
} from "./gitguardian-sync-test-helpers.ts";

const KEYED = { "gitguardian.api_key": KEY };

type FindingRow = {
  source: string;
  kind: string;
  status: string;
  raw_status: string;
  first_seen: number;
  last_seen: number;
  resolved_at: number | null;
  dedupe_key: string | null;
  project_ref: string | null;
};

function finding(h: ReturnType<typeof harness>): FindingRow | null {
  return h.db
    .query(
      "SELECT source, kind, status, raw_status, first_seen, last_seen, resolved_at, dedupe_key, project_ref FROM security_finding WHERE item_id = 'gitguardian:4242'",
    )
    .get() as FindingRow | null;
}

describe("gitguardian sync through the real finding store", () => {
  test("a TRIGGERED -> RESOLVED re-sync resolves the finding and keeps first_seen", async () => {
    const h = harness(KEYED);
    const at = (status: string) =>
      recordingFetch((u) =>
        isIncidentList(u)
          ? page([
              inc(4242, {
                status,
                resolved_at: status === "RESOLVED" ? "2026-12-02T00:00:00Z" : null,
              }),
            ])
          : occurrence(),
      );

    await runSync(h, at("TRIGGERED").fetch, null, 1_000);
    const open = finding(h);
    expect(open).toMatchObject({
      source: "gitguardian",
      kind: "secret",
      status: "open",
      raw_status: "TRIGGERED",
      first_seen: 1_000,
      resolved_at: null,
      dedupe_key: "gitguardian:4242",
      project_ref: "gitguardian:acme/pay",
    });

    await runSync(h, at("RESOLVED").fetch, null, 2_000);
    const resolved = finding(h);
    expect(resolved).toMatchObject({
      status: "resolved",
      raw_status: "RESOLVED",
      first_seen: 1_000,
      last_seen: 2_000,
      resolved_at: 2_000,
    });
  });
});
