import { describe, expect, test } from "bun:test";
import { SyncRequestFailedError } from "../../sync/types.ts";
import type { AdoAsk, AdoRequest } from "./request.ts";
import { readTicketTypes } from "./types.ts";

const TYPES = {
  value: [
    {
      name: "Bug",
      states: [
        { name: "New", category: "Proposed" },
        { name: "Ready for test", category: "Resolved" },
        { name: "Done", category: "Completed" },
      ],
    },
    { name: "Epic", states: [{ name: "Done", category: "InProgress" }] },
    { name: "Test Case", states: [{ name: "Design", category: "Proposed" }] },
    { name: "Odd" },
  ],
};
const CATEGORIES = {
  value: [
    { referenceName: "Microsoft.EpicCategory", workItemTypes: [{ name: "Epic" }] },
    { referenceName: "Microsoft.HiddenCategory", workItemTypes: [{ name: "Test Case" }, {}] },
  ],
};

function asking(types: unknown, categories: unknown): { ask: AdoAsk; asked: AdoRequest[] } {
  const asked: AdoRequest[] = [];
  const ask: AdoAsk = async (_what, req) => {
    asked.push(req);
    const data = req.path.at(-1) === "workitemtypes" ? types : categories;
    return { data: data as Record<string, unknown>, continuationToken: null, waitUntil: null };
  };
  return { ask, asked };
}

describe("readTicketTypes", () => {
  test("knows each type's own states, and the types Microsoft hides", async () => {
    const { ask, asked } = asking(TYPES, CATEGORIES);
    const types = await readTicketTypes(ask, "p-1");
    expect(asked.map((r) => r.path.join("/"))).toEqual([
      "p-1/_apis/wit/workitemtypes",
      "p-1/_apis/wit/workitemtypecategories",
    ]);
    expect(types.category("Bug", "Done")).toBe("Completed");
    expect(types.category("Epic", "Done")).toBe("InProgress");
    expect(types.category("Bug", "Ready for test")).toBe("Resolved");
    expect(types.category("Bug", "constructor")).toBeUndefined();
    expect(types.category("Nothing", "Done")).toBeUndefined();
    expect(types.category("Odd", "New")).toBeUndefined();
    expect([...types.hidden]).toEqual(["Test Case"]);
  });

  test("the states that close a ticket: only those that close it in every type that has them", async () => {
    const { ask } = asking(TYPES, CATEGORIES);
    expect((await readTicketTypes(ask, "p-1")).closedStates).toEqual([]);
    const agreed = {
      value: [
        { name: "Bug", states: [{ name: "Closed", category: "Completed" }] },
        {
          name: "Task",
          states: [
            { name: "Closed", category: "Completed" },
            { name: "Cut", category: "Removed" },
            { name: "Active", category: "InProgress" },
          ],
        },
      ],
    };
    expect((await readTicketTypes(asking(agreed, CATEGORIES).ask, "p")).closedStates).toEqual([
      "Closed",
      "Cut",
    ]);
  });

  test.each([
    ["no list of types", {}, CATEGORIES],
    ["no type at all", { value: [] }, CATEGORIES],
    ["no list of categories", TYPES, {}],
  ])("%s is a failure, not a project without types", async (_name, types, categories) => {
    await expect(readTicketTypes(asking(types, categories).ask, "p")).rejects.toBeInstanceOf(
      SyncRequestFailedError,
    );
  });
});
