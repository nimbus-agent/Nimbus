import { describe, expect, test } from "bun:test";
import type { PlannedAction } from "../../engine/types.ts";
import { isConnectorWriteToolId } from "../connector-write-registry.ts";
import { dropUnrowedWriteTools } from "../lazy-mesh/mesh/tool-merge.ts";
import { createConnectorDispatcher, type McpToolListingClient } from "../registry.ts";
import { namesUnrowedWrite, UNROWED_WRITE_TOOL_IDS } from "./unrowed.ts";

const IDS = [...UNROWED_WRITE_TOOL_IDS];

/** A write the connector serves before it has a row can be neither offered nor run. */
describe("write tools with no row", () => {
  test("monday.com's five writes are the list", () => {
    expect(IDS.sort()).toEqual([
      "monday_comment_add",
      "monday_item_assign",
      "monday_item_create",
      "monday_item_status_set",
      "monday_item_update",
    ]);
  });

  test("are dropped from the merged tool map, under either key; reads stay", () => {
    const merged = Object.fromEntries(
      [...IDS.flatMap((id) => [id, `monday_${id}`]), "monday_monday_item_get"].map((key) => [
        key,
        {},
      ]),
    );
    dropUnrowedWriteTools(merged);
    expect(Object.keys(merged)).toEqual(["monday_monday_item_get"]);
  });

  test.each(IDS)("%s is refused at dispatch even when a mesh still lists it", async (id) => {
    let ran = false;
    const key = `monday_${id}`;
    const client: McpToolListingClient = {
      listTools: async () => ({
        [key]: {
          execute: async () => {
            ran = true;
            return {};
          },
        },
      }),
    };
    const action: PlannedAction = { type: key, payload: {} };
    await expect(createConnectorDispatcher(client).dispatch(action)).rejects.toThrow();
    expect(ran).toBe(false);
  });

  test("count as writes, so a federated invoke refuses them (I26)", () => {
    for (const id of IDS) expect(isConnectorWriteToolId(id)).toBe(true);
  });

  test("a read is not one", () => {
    expect(namesUnrowedWrite("monday_monday_item_list")).toBe(false);
  });
});
