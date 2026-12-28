import { describe, expect, test } from "bun:test";
import {
  FIREBASE_TESTER_EMAIL_REFUSAL,
  NETLIFY_BRANCH_OR_PRODUCTION_REFUSAL,
  TESTFLIGHT_ALLOW_PUBLIC_LINK_REFUSAL,
} from "./deploy-refusals.ts";
import { modelWriteRefusal } from "./model-write-refusals.ts";
import { mcp, rowOf } from "./testing/d3b-templates.test-helpers.ts";
import { pickBeforeReaderArgs } from "./types.ts";

describe("D3b guards (the reader refuses before any prompt, fail closed)", () => {
  const netlify = () => {
    const g = rowOf("netlify_build_trigger").before?.guard;
    if (g === undefined) throw new Error("no guard");
    return g;
  };
  const site = (branch: unknown) =>
    mcp({ name: "n", build_settings: branch === undefined ? {} : { repo_branch: branch } });
  const pick = (o: Record<string, unknown>) =>
    pickBeforeReaderArgs(["siteId", "branch", "production"], o);

  test("netlify: a branch equal to the production branch refuses; another allows", () => {
    const g = netlify();
    expect(g.appliesTo(pick({ siteId: "s", branch: "main" }), undefined)).toBe(true);
    expect(
      g.allows(site("main"), pick({ siteId: "s", branch: "main" }), undefined, undefined),
    ).toBe(false);
    expect(
      g.allows(site("main"), pick({ siteId: "s", branch: "feature" }), undefined, undefined),
    ).toBe(true);
  });

  test("netlify: the long ref form cannot slip past, and a case change is a different branch", () => {
    const g = netlify();
    expect(
      g.allows(
        site("main"),
        pick({ siteId: "s", branch: "refs/heads/main" }),
        undefined,
        undefined,
      ),
    ).toBe(false);
    expect(
      g.allows(
        site("refs/heads/main"),
        pick({ siteId: "s", branch: "main" }),
        undefined,
        undefined,
      ),
    ).toBe(false);
    expect(
      g.allows(site("main"), pick({ siteId: "s", branch: "Main" }), undefined, undefined),
    ).toBe(true);
  });

  test("netlify: an unreadable production branch refuses (absent, blank, not a string, a bad reply)", () => {
    const g = netlify();
    const p = pick({ siteId: "s", branch: "feature" });
    for (const reply of [
      site(undefined),
      site(""),
      site("  "),
      site(7),
      mcp([]),
      "text",
      undefined,
    ]) {
      let allowed: boolean;
      try {
        allowed = g.allows(reply, p, undefined, undefined);
      } catch {
        allowed = false;
      }
      expect(allowed).toBe(false);
    }
  });

  test("netlify: a production publish (no branch) is not the guard's business", () => {
    expect(netlify().appliesTo(pick({ siteId: "s", production: true }), undefined)).toBe(false);
  });

  const tf = () => {
    const g = rowOf("testflight_build_distribute").before?.guard;
    if (g === undefined) throw new Error("no guard");
    return g;
  };
  const tfPick = (ids: unknown) =>
    pickBeforeReaderArgs(["appId", "betaGroupIds"], { appId: "1", betaGroupIds: ids });
  const groups = (g: unknown[]) => mcp({ groups: g });

  test("testflight: a public-link group refuses, a private one allows, an absent one refuses", () => {
    const g = tf();
    const list = groups([
      { id: "a", name: "A", isInternalGroup: false, publicLinkEnabled: false },
      { id: "b", name: "B", isInternalGroup: false, publicLinkEnabled: true },
    ]);
    expect(g.allows(list, tfPick(["a"]), undefined, undefined)).toBe(true);
    expect(g.allows(list, tfPick(["b"]), undefined, undefined)).toBe(false);
    expect(g.allows(list, tfPick(["a", "b"]), undefined, undefined)).toBe(false);
    expect(g.allows(list, tfPick(["missing"]), undefined, undefined)).toBe(false);
    expect(g.allows(list, tfPick(["a", "missing"]), undefined, undefined)).toBe(false);
  });

  test("testflight: an unreadable link state refuses, except an internal group, which has none", () => {
    const g = tf();
    const list = groups([
      { id: "i", name: "I", isInternalGroup: true },
      { id: "x", name: "X", isInternalGroup: false },
      { id: "n", name: "N", isInternalGroup: true, publicLinkEnabled: null },
      { id: "s", name: "S", isInternalGroup: false, publicLinkEnabled: "false" },
    ]);
    expect(g.allows(list, tfPick(["i"]), undefined, undefined)).toBe(true);
    expect(g.allows(list, tfPick(["n"]), undefined, undefined)).toBe(true);
    expect(g.allows(list, tfPick(["x"]), undefined, undefined)).toBe(false);
    expect(g.allows(list, tfPick(["s"]), undefined, undefined)).toBe(false);
  });

  test("testflight: malformed targets or a malformed reply refuse", () => {
    const g = tf();
    const list = groups([{ id: "a", isInternalGroup: false, publicLinkEnabled: false }]);
    for (const ids of [[], "a", [1], [""], undefined, null]) {
      expect(g.allows(list, tfPick(ids), undefined, undefined), JSON.stringify(ids)).toBe(false);
    }
    expect(() => g.allows(undefined, tfPick(["a"]), undefined, undefined)).toThrow();
  });
});

describe("D3b model-door refusals", () => {
  const ctx = { chatops: undefined, kb: undefined };
  const refuse = (id: string, input: Record<string, unknown>) => modelWriteRefusal(id, input, ctx);

  test("netlify: neither or both of branch and production is refused with a fixed text", () => {
    expect(refuse("netlify_build_trigger", { siteId: "s" })).toBe(
      NETLIFY_BRANCH_OR_PRODUCTION_REFUSAL,
    );
    expect(refuse("netlify_build_trigger", { siteId: "s", branch: "x", production: true })).toBe(
      NETLIFY_BRANCH_OR_PRODUCTION_REFUSAL,
    );
    expect(refuse("netlify_build_trigger", { siteId: "s", production: false })).toBe(
      NETLIFY_BRANCH_OR_PRODUCTION_REFUSAL,
    );
    expect(refuse("netlify_build_trigger", { siteId: "s", branch: "x" })).toBeUndefined();
    expect(refuse("netlify_build_trigger", { siteId: "s", production: true })).toBeUndefined();
    expect(refuse("netlify_build_trigger", { siteId: "s", branch: null })).toContain(
      "cannot be null",
    );
  });

  test("firebase: tester emails are refused (any non-empty or non-list value); groups only is allowed", () => {
    const base = { appId: "1:1:android:a", releaseId: "r" };
    expect(
      refuse("firebase_app_distribution_distribute", { ...base, testerEmails: ["a@b.co"] }),
    ).toBe(FIREBASE_TESTER_EMAIL_REFUSAL);
    expect(
      refuse("firebase_app_distribution_distribute", { ...base, testerEmails: "a@b.co" }),
    ).toBe(FIREBASE_TESTER_EMAIL_REFUSAL);
    expect(
      refuse("firebase_app_distribution_distribute", {
        ...base,
        testerEmails: [],
        groupAliases: ["qa"],
      }),
    ).toBeUndefined();
    expect(
      refuse("firebase_app_distribution_distribute", { ...base, groupAliases: ["qa"] }),
    ).toBeUndefined();
  });

  test("testflight: allowPublicLink true is refused on the model door; absent or false is allowed (R2-4)", () => {
    const base = { appId: "1", buildId: "b", betaGroupIds: ["g"] };
    expect(refuse("testflight_build_distribute", { ...base, allowPublicLink: true })).toBe(
      TESTFLIGHT_ALLOW_PUBLIC_LINK_REFUSAL,
    );
    expect(refuse("testflight_build_distribute", { ...base, allowPublicLink: "yes" })).toBe(
      TESTFLIGHT_ALLOW_PUBLIC_LINK_REFUSAL,
    );
    expect(refuse("testflight_build_distribute", base)).toBeUndefined();
    expect(
      refuse("testflight_build_distribute", { ...base, allowPublicLink: false }),
    ).toBeUndefined();
  });

  test("production deploys are NOT refused to the model (OR-D3-1)", () => {
    expect(
      refuse("vercel_deployment_redeploy", { deploymentId: "d", target: "production" }),
    ).toBeUndefined();
    expect(
      refuse("vercel_deployment_promote", { projectId: "p", deploymentId: "d" }),
    ).toBeUndefined();
    expect(refuse("netlify_build_trigger", { siteId: "s", production: true })).toBeUndefined();
  });

  test("the refusals name no input", () => {
    for (const text of [NETLIFY_BRANCH_OR_PRODUCTION_REFUSAL, FIREBASE_TESTER_EMAIL_REFUSAL]) {
      expect(text).not.toMatch(/[{}]/);
    }
  });
});
