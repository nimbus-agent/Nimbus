import { afterEach, describe, expect, test } from "bun:test";
import { azureDevopsFetchOneUrlIsSupported } from "./fetch-one.ts";
import { azureCode } from "./testing/build.ts";
import { signInPage } from "./testing/fake-azure-devops.ts";
import { RUNNING } from "./testing/fake-builds.ts";
import { closeWorlds, PAY, WEB, world } from "./testing/world.ts";

afterEach(closeWorlds);

const address = (id: number, project = "Payments"): string =>
  `https://dev.azure.com/acme/${project}/_build/results?buildId=${String(id)}`;

type World = ReturnType<typeof world>;
const opened = async (w: World, url: string) => await w.sync.fetchOne?.(w.ctx, url);
const isBuild = (path: string): boolean => path.includes("/_apis/build/builds");

describe("opening one build by its address", () => {
  test("only one of the signed-in organization is supported", () => {
    expect(azureDevopsFetchOneUrlIsSupported(address(7), "acme")).toBe(true);
    expect(azureDevopsFetchOneUrlIsSupported(address(7), "other")).toBe(false);
    expect(azureDevopsFetchOneUrlIsSupported(address(7), null)).toBe(false);
  });

  test.each([
    [address(7)],
    [`${address(7, "payments")}&view=logs`],
    ["https://acme.visualstudio.com/Payments/_build/results?buildId=7"],
  ])("%s is stored as the sync stores it", async (url) => {
    const w = world([PAY]);
    w.azure.ci.put(7, PAY.id);
    expect(await opened(w, url)).toEqual({
      status: "indexed",
      itemId: "azure_devops:p-pay/build-7",
    });
    const row = w.db.query("SELECT url, metadata FROM item WHERE type = 'ci_run'").get() as {
      url: string;
      metadata: string;
    };
    expect(row.url).toBe(address(7));
    expect(JSON.parse(row.metadata)).toMatchObject({ conclusion: "success", repo: "acme/shop" });
    // The sync knows the same build again.
    expect(await w.run()).toMatchObject({ itemsUpserted: 0 });
  });

  test("one that is running, and is deleted before the next sync, does not stay", async () => {
    const w = world([PAY]);
    w.azure.ci.put(7, PAY.id, RUNNING);
    await opened(w, address(7));
    expect(w.ids()).toEqual(["p-pay/build-7"]);
    w.azure.ci.remove(7);
    await w.run();
    expect(w.ids()).toEqual([]);
  });

  test.each([
    ["one that does not exist", 99],
    ["one of another project", 8],
    ["one that is marked as deleted", 9],
  ])("%s is absent, and nothing is stored", async (_name, id) => {
    const w = world();
    w.azure.ci.put(8, WEB.id);
    w.azure.ci.put(9, PAY.id, { deleted: true });
    expect(await opened(w, address(id))).toEqual({ status: "not_found", reason: "absent" });
    expect(w.ids()).toEqual([]);
  });

  test("a project the owner did not list is absent, without a request", async () => {
    const w = world([PAY, WEB], ["web"]);
    w.azure.ci.put(7, PAY.id);
    expect(await opened(w, address(7))).toEqual({ status: "not_found", reason: "absent" });
    expect(w.azure.calls).toEqual([]);
  });

  test("an old name that leads to a project that is not listed: no build is asked for", async () => {
    const w = world([PAY, WEB], ["old web"]);
    w.azure.ci.put(7, PAY.id);
    w.azure.intercept = (c) =>
      c.path === "_apis/projects/Old Web" ? Response.json(PAY) : undefined;
    expect(await opened(w, address(7, "Old%20Web"))).toEqual({
      status: "not_found",
      reason: "absent",
    });
    expect(w.azure.calls.some((c) => isBuild(c.path))).toBe(false);
  });

  test("an answer about another build is not stored", async () => {
    const w = world([PAY]);
    w.azure.intercept = (c) =>
      isBuild(c.path) ? Response.json({ id: 8, definition: { name: "Deploy" } }) : undefined;
    expect(await opened(w, address(7))).toEqual({ status: "not_found", reason: "absent" });
    expect(w.ids()).toEqual([]);
  });

  test("an answer that names another project is not stored", async () => {
    const w = world([PAY]);
    const elsewhere = { id: 7, definition: { name: "Deploy" }, project: { id: "p-x", name: "X" } };
    w.azure.intercept = (c) => (isBuild(c.path) ? Response.json(elsewhere) : undefined);
    expect(await opened(w, address(7))).toEqual({ status: "not_found", reason: "absent" });
    expect(w.ids()).toEqual([]);
  });

  describe("code in another project, which the build names by its id", () => {
    const SHARED = { id: "11111111-2222-3333-4444-555555555555", name: "Shared Code" };
    const code = azureCode(`https://dev.azure.com/acme/${SHARED.id}/_git/API`);
    const repoIn = (w: World): unknown => {
      const row = w.db.query("SELECT metadata FROM item WHERE type = 'ci_run'").get();
      return JSON.parse((row as { metadata: string }).metadata).repo;
    };

    test("is stored as the sync stores it, also over the sync's row", async () => {
      const w = world([PAY, SHARED]);
      w.azure.ci.put(7, PAY.id, code);
      await w.run();
      expect(repoIn(w)).toBe("acme/shared%20code/api");
      await opened(w, address(7));
      expect(repoIn(w)).toBe("acme/shared%20code/api");
      expect(await w.run()).toMatchObject({ itemsUpserted: 0 });
    });

    test.each([403, 404])(
      "may not be looked up (%p): the build is stored without it",
      async (status) => {
        const w = world([PAY, SHARED]);
        w.azure.ci.put(7, PAY.id, code);
        w.azure.intercept = (c) =>
          c.path === `_apis/projects/${SHARED.id}` ? Response.json({}, { status }) : undefined;
        expect(await opened(w, address(7))).toMatchObject({ status: "indexed" });
        expect(repoIn(w)).toBeUndefined();
      },
    );

    test("of a project that is not listed is not named", async () => {
      const w = world([PAY, SHARED], ["payments"]);
      w.azure.ci.put(7, PAY.id, code);
      expect(await opened(w, address(7))).toMatchObject({ status: "indexed" });
      expect(repoIn(w)).toBeUndefined();
    });
  });

  test.each([
    ["a missing right", () => Response.json({}, { status: 403 })],
    ["a dead token, or one that may not read builds", signInPage],
  ])("%s", async (_name, answer) => {
    const w = world([PAY]);
    w.azure.intercept = (c) => (isBuild(c.path) ? answer() : undefined);
    expect(await opened(w, address(7))).toEqual({ status: "not_found", reason: "unauthorized" });
  });

  test("a connector removed while the answer was on its way: nothing is written", async () => {
    const w = world([PAY]);
    w.azure.ci.put(7, PAY.id);
    w.azure.intercept = (c) => {
      if (isBuild(c.path)) void w.sync.abortForRemoval?.();
      return undefined;
    };
    expect(await opened(w, address(7))).toEqual({ status: "not_found", reason: "no_credential" });
    expect(w.ids()).toEqual([]);
  });
});
