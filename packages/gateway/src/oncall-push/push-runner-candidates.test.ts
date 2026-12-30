import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { seedPostmortemRecord } from "../incident/__fixtures__/postmortem-seed.ts";
import { getById } from "../incident/incident-store.ts";
import { candidatesPart } from "./push-candidates.ts";

test("the pushed copy says which deployments may matter", async () => {
  const { db, recordId } = await seedPostmortemRecord();
  const text = candidatesPart(db, getById(db, recordId)?.record_json ?? "");
  expect(text).toContain("## Deployments that may matter");
  db.close();
});

test("a failure leaves one line and no error text", async () => {
  const { db, recordId } = await seedPostmortemRecord();
  const json = getById(db, recordId)?.record_json ?? "";
  db.close();
  for (const [from, text] of [
    [db, "not json"],
    [{} as Database, "{}"],
  ] as const) {
    expect(candidatesPart(from, text)).toBe(
      "## Deployments that may matter\n\n_They could not be read this time; `nimbus incident show` has the live view._",
    );
  }
  expect(json).not.toBe("");
});
