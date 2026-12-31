/** A sign-in with another token or account while a sync, or the fetch of one address, is under way. */

import { afterEach, describe, expect, test } from "bun:test";
import { UnauthenticatedError } from "../sync/types.ts";
import { type AdoCall, signInPage, VAULT } from "./azure-devops/testing/fake-azure-devops.ts";
import { closeWorlds, MINE, PAY, world } from "./azure-devops/testing/world.ts";

afterEach(closeWorlds);

/** The three stored values, as a sign-in changes them. */
function signedIn() {
  const values = new Map(Object.entries(VAULT));
  const set = (key: string, value: string | null): void => {
    if (value === null) values.delete(`azure_devops.${key}`);
    else values.set(`azure_devops.${key}`, value);
  };
  return { set, getSecret: async (key: string) => values.get(`azure_devops.${key}`) ?? null };
}

const readsChanges = (call: AdoCall): boolean => call.path.includes("workitemrevisions");

describe("while a sync runs", () => {
  test("another account: nothing of the old one's work is kept, and the next run follows at once", async () => {
    const w = world([PAY]);
    w.azure.put(1, PAY.id, MINE);
    const { set, getSecret } = signedIn();
    w.azure.intercept = (call) => {
      if (readsChanges(call)) set("user_id", "somebody-else");
      return undefined;
    };
    expect(await w.run({ getSecret })).toMatchObject({ cursor: null, hasMore: true });
    expect(w.myWork()).toEqual([]);
  });

  test("the old token stops working: the new sign-in is not marked as refused", async () => {
    const w = world([PAY]);
    const { set, getSecret } = signedIn();
    w.azure.intercept = (call) => {
      if (!readsChanges(call)) return undefined;
      set("token", "the-new-one");
      return signInPage();
    };
    expect(await w.run({ getSecret })).toMatchObject({ hasMore: true });
    // The same account: what was read so far still counts.
    expect(w.report()?.projects).toEqual(["Payments"]);
  });

  test("a sign-in that is not finished yet counts as another one", async () => {
    const w = world([PAY]);
    const { set, getSecret } = signedIn();
    w.azure.intercept = (call) => {
      if (!readsChanges(call)) return undefined;
      set("token", null);
      return signInPage();
    };
    expect(await w.run({ getSecret })).toMatchObject({ cursor: null, hasMore: true });
  });

  test("a renewed token of the same account does not disturb a run that succeeds", async () => {
    const w = world([PAY]);
    w.azure.put(1, PAY.id, MINE);
    const { set, getSecret } = signedIn();
    w.azure.intercept = (call) => {
      if (readsChanges(call)) set("token", "the-new-one");
      return undefined;
    };
    expect(await w.run({ getSecret })).toMatchObject({ hasMore: false });
    expect(w.myWork()).toEqual(["1"]);
  });

  test("a run that ends because the connector was removed stays ended", async () => {
    const w = world([PAY]);
    const { set, getSecret } = signedIn();
    w.azure.intercept = (call) => {
      if (!readsChanges(call)) return undefined;
      void w.sync.abortForRemoval?.();
      set("token", null);
      return undefined;
    };
    const result = await w.run({ getSecret });
    expect(result.hasMore).toBe(false);
  });

  test("without a new sign-in a refused token is reported", async () => {
    const w = world([PAY]);
    w.azure.intercept = (call) => (readsChanges(call) ? signInPage() : undefined);
    expect(await w.failure({ getSecret: signedIn().getSecret })).toBeInstanceOf(
      UnauthenticatedError,
    );
  });
});

describe("while the stored values are read", () => {
  /** The whole sign-in happens between two reads. */
  function changedBetweenReads() {
    const { set, getSecret } = signedIn();
    return async (key: string) => {
      const value = await getSecret(key);
      if (key === "token") {
        set("org", "other");
        set("token", "the-other-ones");
      }
      return value;
    };
  }

  test("one organization's token is never sent to another: a sync", async () => {
    const w = world([PAY]);
    expect(await w.run({ getSecret: changedBetweenReads() })).toMatchObject({ itemsUpserted: 0 });
    expect(w.azure.calls).toEqual([]);
  });

  test("one organization's token is never sent to another: one address", async () => {
    const w = world([PAY]);
    const ctx = { ...w.ctx, getSecret: changedBetweenReads() };
    const url = "https://dev.azure.com/other/Payments/_workitems/edit/1";
    expect(await w.sync.fetchOne?.(ctx, url)).toMatchObject({ status: "not_found" });
    expect(w.azure.calls).toEqual([]);
  });
});
