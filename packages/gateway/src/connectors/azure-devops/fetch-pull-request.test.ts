import { afterEach, describe, expect, test } from "bun:test";
import { azureDevopsFetchOneUrlIsSupported } from "./fetch-one.ts";
import { signInPage } from "./testing/fake-azure-devops.ts";
import { ADA } from "./testing/pull-request.ts";
import { closeWorlds, PAY, WEB, world } from "./testing/world.ts";

afterEach(closeWorlds);

const address = (id: number, project = "Payments", repo = "API"): string =>
  `https://dev.azure.com/acme/${project}/_git/${repo}/pullrequest/${String(id)}`;

type World = ReturnType<typeof world>;
const opened = async (w: World, url: string) => await w.sync.fetchOne?.(w.ctx, url);

describe("opening one pull request by its address", () => {
  test("only one of the signed-in organization is supported", () => {
    expect(azureDevopsFetchOneUrlIsSupported(address(7), "acme")).toBe(true);
    expect(azureDevopsFetchOneUrlIsSupported(address(7), "other")).toBe(false);
    expect(azureDevopsFetchOneUrlIsSupported(address(7), null)).toBe(false);
  });

  test.each([
    [address(7)],
    [address(7, "payments", "api")],
    ["https://acme.visualstudio.com/Payments/_git/API/pullrequest/7"],
  ])("%s is read with its votes and stored as the sync stores it", async (url) => {
    const w = world();
    const change = { reviewers: [{ ...ADA, vote: 10 }], workItemRefs: [{ id: "3" }] };
    w.azure.pull(7, PAY.id, { ...change, description: "x".repeat(900) });
    expect(await opened(w, url)).toEqual({ status: "indexed", itemId: "azure_devops:pr-7" });
    expect(w.azure.calls).toHaveLength(1);
    const row = w.db.query("SELECT url, metadata FROM item WHERE type = 'pr'").get() as {
      url: string;
      metadata: string;
    };
    expect(row.url).toBe(address(7));
    expect(JSON.parse(row.metadata)).toMatchObject({ ado_project_id: PAY.id, work_items: [3] });
    expect(w.ids()).toContain("pr-7#reviewer-guid-ada");
    // The sync knows the same pull request again.
    w.azure.calls.length = 0;
    await w.run();
    expect(w.azure.askedSingly()).toEqual([]);
  });

  test("the short address, where project and repository have the same name", async () => {
    const w = world([{ id: "p-api", name: "API" }]);
    w.azure.pull(7, "p-api");
    const url = "https://dev.azure.com/acme/_git/API/pullrequest/7";
    expect(await opened(w, url)).toEqual({ status: "indexed", itemId: "azure_devops:pr-7" });
  });

  test("another organization's address is not asked for", async () => {
    const w = world();
    const url = address(7).replace("/acme/", "/evil/");
    expect(await opened(w, url)).toEqual({ status: "unsupported_url" });
    expect(w.azure.calls).toEqual([]);
  });

  test.each([
    ["one that does not exist", address(99)],
    ["one of another project", address(8)],
    ["one of another repository", address(7, "Payments", "Other")],
  ])("%s is absent, and nothing is stored", async (_name, url) => {
    const w = world();
    w.azure.pull(7, PAY.id);
    w.azure.pull(8, WEB.id);
    expect(await opened(w, url)).toEqual({ status: "not_found", reason: "absent" });
    expect(w.ids()).toEqual([]);
  });

  test("a project the owner did not list is absent, without a request", async () => {
    const w = world([PAY, WEB], ["web"]);
    w.azure.pull(7, PAY.id);
    expect(await opened(w, address(7))).toEqual({ status: "not_found", reason: "absent" });
    expect(w.azure.calls).toEqual([]);
  });

  test("an answer from a project that is not listed is absent too: an old name still leads there", async () => {
    const w = world([PAY, WEB], ["web"]);
    w.azure.pull(7, PAY.id);
    w.azure.intercept = () => Response.json(w.azure.pulls.get(7));
    expect(await opened(w, address(7, "Web"))).toEqual({ status: "not_found", reason: "absent" });
    expect(w.ids()).toEqual([]);
  });

  test.each([
    ["a missing right", () => Response.json({}, { status: 403 })],
    ["a dead token, or one that may not read code", signInPage],
  ])("%s", async (_name, answer) => {
    const w = world();
    w.azure.intercept = answer;
    expect(await opened(w, address(7))).toEqual({ status: "not_found", reason: "unauthorized" });
  });

  test("removed while it was read: nothing is stored", async () => {
    const w = world();
    w.azure.pull(7, PAY.id);
    w.azure.intercept = () => {
      void w.sync.abortForRemoval?.();
      return undefined;
    };
    expect(await opened(w, address(7))).toEqual({ status: "not_found", reason: "no_credential" });
    expect(w.ids()).toEqual([]);
  });
});
