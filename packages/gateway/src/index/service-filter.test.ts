import { describe, expect, test } from "bun:test";
import { serviceCondition } from "./service-filter.ts";

describe("serviceCondition", () => {
  test("nothing given limits nothing; an empty list matches nothing", () => {
    expect(serviceCondition(undefined)).toBeUndefined();
    expect(serviceCondition("")).toBeUndefined();
    expect(serviceCondition([])).toEqual({ sql: "0", params: [] });
  });

  test("one source and several are bound, never written into the SQL", () => {
    expect(serviceCondition("jira")).toEqual({ sql: "i.service = ?", params: ["jira"] });
    expect(serviceCondition(["jira"], "service")).toEqual({ sql: "service = ?", params: ["jira"] });
    expect(serviceCondition(["jira", "x' OR 1"])).toEqual({
      sql: "i.service IN (?, ?)",
      params: ["jira", "x' OR 1"],
    });
  });
});
