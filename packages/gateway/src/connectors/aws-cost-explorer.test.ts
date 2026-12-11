import { expect, test } from "bun:test";

import type { SyncContext } from "../sync/types.ts";
import { AWS_CE_GAPS, type AwsCeCli, readCeMonth } from "./aws-cost-explorer.ts";

const NOW = Date.UTC(2026, 10, 20, 9);
const ctx = { rateLimiter: { acquire: async () => {} } } as unknown as SyncContext;

/** A Cost Explorer CLI that answers each call in turn from `replies`. */
function cliOf(...replies: { ok: boolean; text: string }[]): AwsCeCli {
  let i = 0;
  return {
    run: async () => {
      const reply = replies[i];
      i += 1;
      if (reply === undefined) throw new Error("an unexpected extra Cost Explorer call");
      return reply;
    },
  };
}

const read = (cli: AwsCeCli) =>
  readCeMonth(ctx, cli, "111111111111", "2026-11", NOW, { requests: 0 }, Date.now() + 60_000);

const failed = { ok: false, text: "" };
const firstPage = {
  ok: true,
  text: JSON.stringify({ ResultsByTime: [], NextPageToken: "next" }),
};

test("a first page the CLI cannot run is the account-wide read gap", async () => {
  expect(await read(cliOf(failed))).toEqual({ kind: "gap", reason: AWS_CE_GAPS.read });
});

test("a later page the CLI cannot run fails only its month", async () => {
  const r = await read(cliOf(firstPage, failed));
  expect(r.kind).toBe("month_gap");
  expect(r.kind === "month_gap" ? r.reason : "").toContain("reply could not be read");
});

test("a first page that is not a JSON object fails only its month", async () => {
  for (const text of ["not json", "[]", "null"]) {
    const r = await read(cliOf({ ok: true, text }));
    expect(r.kind).toBe("month_gap");
  }
});
