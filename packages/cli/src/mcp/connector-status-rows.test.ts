import { describe, expect, it } from "bun:test";
import { createMockIpcClient } from "../../test/helpers/mock-ipc-client.ts";
import { connectorStatusRows } from "./connector-status-rows.ts";

describe("connectorStatusRows", () => {
  it("leaves out a connector nobody set up", async () => {
    const github = { serviceId: "github", status: "ok", healthState: "healthy" };
    const slack = { serviceId: "slack", status: "ok", healthState: "not_configured" };
    const ipc = createMockIpcClient([[github, slack]]);
    expect(await connectorStatusRows(ipc.client)).toEqual([github]);
    expect(ipc.calls[0]?.method).toBe("connector.listStatus");
  });

  it("passes an answer that is no list through", async () => {
    expect(await connectorStatusRows(createMockIpcClient([{ odd: true }]).client)).toEqual({
      odd: true,
    });
  });
});
