import { afterEach, describe, expect, test } from "bun:test";

import { call, dbs, setup } from "./testing/incident-rpc.test-helpers.ts";

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

describe("incident.list { cascade: true } when the dependency map cannot be read", () => {
  test("answers the records with `groups: null`, which says the groups were not read", async () => {
    const out = (await call(setup(), "incident.list", { cascade: true }, "cli", () => {
      throw new Error("bad nimbus.toml");
    })) as { records: unknown[]; groups: unknown };
    expect(out.records).toEqual([]);
    expect(out.groups).toBeNull();
  });
});
