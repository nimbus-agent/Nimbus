import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { adoContext, signInPage, VAULT } from "./testing/fake-azure-devops.ts";
import { closeWorlds, PAY, WEB, world } from "./testing/world.ts";

afterEach(closeWorlds);

const address = (id: number, project = "Payments"): string =>
  `https://dev.azure.com/acme/${project}/_workitems/edit/${String(id)}`;

async function opened(w: ReturnType<typeof world>, url: string) {
  return await w.sync.fetchOne?.(w.ctx, url);
}

describe("opening one ticket by its address", () => {
  test.each([[address(7)], ["https://acme.visualstudio.com/Payments/_workitems/edit/7"]])(
    "%s is read and stored as the sync stores it",
    async (url) => {
      const w = world();
      w.azure.put(7, PAY.id);
      expect(await opened(w, url)).toEqual({ status: "indexed", itemId: "azure_devops:7" });
      const row = w.db.query("SELECT url, metadata FROM item").get() as {
        url: string;
        metadata: string;
      };
      expect(row.url).toBe(address(7));
      expect(JSON.parse(row.metadata)).toMatchObject({ ado_project_id: PAY.id });
    },
  );

  test("another organization's address is not asked for", async () => {
    const w = world();
    const url = "https://dev.azure.com/evil/Payments/_workitems/edit/7";
    expect(await opened(w, url)).toEqual({ status: "unsupported_url" });
    expect(w.azure.calls).toEqual([]);
  });

  test.each<[string, string, (w: ReturnType<typeof world>) => void]>([
    ["a ticket that does not exist", address(99), () => {}],
    ["a deleted ticket", address(7), (w) => w.azure.put(7, PAY.id, {}, { deleted: "row" })],
    [
      "a hidden type",
      address(7),
      (w) => w.azure.put(7, PAY.id, { "System.WorkItemType": "Test Case" }),
    ],
    ["a ticket of another project", address(7), (w) => w.azure.put(7, WEB.id)],
    ["a project that does not exist", address(7, "Nowhere"), () => {}],
  ])("%s is absent, and nothing is stored", async (_name, url, prepare) => {
    const w = world();
    prepare(w);
    expect(await opened(w, url)).toEqual({ status: "not_found", reason: "absent" });
    expect(w.ids()).toEqual([]);
  });

  test("an old name that leads to a project that is not listed: no ticket is asked for", async () => {
    const w = world([PAY, WEB], ["old web"]);
    w.azure.put(7, PAY.id);
    w.azure.intercept = (c) =>
      c.path === "_apis/projects/Old Web" ? Response.json(PAY) : undefined;
    const absent = { status: "not_found", reason: "absent" } as const;
    expect(await opened(w, address(7, "Old%20Web"))).toEqual(absent);
    expect(w.azure.calls).toHaveLength(1);
  });

  test("a project the owner did not list is absent, without a request", async () => {
    const w = world([PAY, WEB], ["web"]);
    w.azure.put(7, PAY.id);
    expect(await opened(w, address(7))).toEqual({ status: "not_found", reason: "absent" });
    expect(w.azure.calls).toEqual([]);
    w.config = { kind: "error", message: "x" };
    expect(await opened(w, address(7, "Web"))).toEqual({ status: "not_found", reason: "absent" });
    expect(w.azure.calls).toEqual([]);
  });

  test.each<[string, () => Response | Promise<Response>, object]>([
    ["a dead token", signInPage, { status: "not_found", reason: "unauthorized" }],
    [
      "a missing right",
      () => Response.json({}, { status: 403 }),
      { status: "not_found", reason: "unauthorized" },
    ],
    [
      "a server error",
      () => Response.json({}, { status: 500 }),
      { status: "not_found", reason: "upstream_error" },
    ],
    ["too many requests", () => Response.json({}, { status: 429 }), { status: "rate_limited" }],
    [
      "no network",
      () => {
        throw new TypeError("fetch failed");
      },
      { status: "not_found", reason: "unreachable" },
    ],
  ])("%s", async (_name, answer, expected) => {
    const w = world();
    w.azure.intercept = answer as never;
    expect(await opened(w, address(7))).toEqual(expected as never);
  });

  test("not signed in", async () => {
    const w = world();
    const { ctx, db } = adoContext({ "azure_devops.org": VAULT["azure_devops.org"] });
    expect(await w.sync.fetchOne?.(ctx, address(7))).toEqual({
      status: "not_found",
      reason: "no_credential",
    });
    (db as Database).close();
  });

  test("removed while it was read: nothing is stored", async () => {
    const w = world();
    w.azure.put(7, PAY.id);
    w.azure.intercept = (c) => {
      if (c.path.endsWith("workitemsbatch")) void w.sync.abortForRemoval?.();
      return undefined;
    };
    expect(await opened(w, address(7))).toEqual({ status: "not_found", reason: "no_credential" });
    expect(w.ids()).toEqual([]);
  });
});
