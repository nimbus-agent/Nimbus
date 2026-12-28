import { describe, expect, test } from "bun:test";
import { ConnectorRpcError } from "../../ipc/connector-rpc-shared.ts";
import { adoptLocalAuth, parseAdoptRequest } from "./adopt-local-auth.ts";
import type { RunCli } from "./local-auth-host.ts";
import { harness, TOKEN } from "./testing/adopt-local-auth.test-helpers.ts";

describe("parseAdoptRequest", () => {
  test("reads source, the matching selector and replace", () => {
    expect(parseAdoptRequest({ source: "gh", account: "octocat", replace: true })).toEqual({
      source: "gh",
      account: "octocat",
      replace: true,
    });
    expect(parseAdoptRequest({ source: "aws", profile: "dev" })).toEqual({
      source: "aws",
      profile: "dev",
      replace: false,
    });
  });
  test("an unknown source is refused", () => {
    expect(() => parseAdoptRequest({ source: "svn" })).toThrow(ConnectorRpcError);
  });
  test("an undefined request is refused the same way", () => {
    expect(() => parseAdoptRequest(undefined)).toThrow(ConnectorRpcError);
  });
  test("reads a kubectl context selector", () => {
    expect(parseAdoptRequest({ source: "kubectl", context: "prod-eu", replace: false })).toEqual({
      source: "kubectl",
      context: "prod-eu",
      replace: false,
    });
  });
  test("reads a gcloud project selector", () => {
    expect(parseAdoptRequest({ source: "gcloud", project: "acme-prod" })).toEqual({
      source: "gcloud",
      project: "acme-prod",
      replace: false,
    });
  });
});

describe("adoptLocalAuth — gate order", () => {
  test("a denied gate spawns NOTHING and authenticates NOTHING", async () => {
    const h = harness();
    const out = await adoptLocalAuth(
      { source: "gh", account: "octocat", replace: false },
      h.deps({ gate: { status: "rejected", reason: "User declined consent gate." } }),
    );
    expect(out).toEqual({ status: "rejected", reason: "User declined consent gate." });
    expect(h.spawned.filter((a) => a[0] === "gh")).toEqual([]);
    expect(h.authed).toEqual([]);
  });

  test("the gate payload names what is taken, never a token, under the one action type", async () => {
    const h = harness();
    await adoptLocalAuth({ source: "gh", account: "work-user", replace: false }, h.deps());
    expect(h.gated).toHaveLength(1);
    expect(h.gated[0]?.type).toBe("connector.adoptLocalAuth");
    expect(h.gated[0]?.payload).toMatchObject({
      source: "gh",
      host: "github.com",
      account: "work-user",
    });
    const summary = String(h.gated[0]?.payload?.["summary"]);
    expect(summary).toContain("work-user");
    expect(summary).toContain("does not disconnect Nimbus");
    expect(summary).not.toMatch(/scopes? granted/i);
    expect(JSON.stringify(h.gated)).not.toContain("SENTINEL");
  });
});

describe("adoptLocalAuth — gh", () => {
  test("passes --user for a multi-account hosts.yml and hands the token to the github handler", async () => {
    const h = harness();
    const out = await adoptLocalAuth(
      { source: "gh", account: "work-user", replace: false },
      h.deps(),
    );
    expect(h.spawned).toContainEqual([
      "gh",
      "auth",
      "token",
      "--hostname",
      "github.com",
      "--user",
      "work-user",
    ]);
    expect(h.authed).toEqual([{ service: "github", token: TOKEN }]);
    expect(out).toEqual({
      ok: true,
      source: "gh",
      service: "github",
      verified: "verified",
      scopes: ["repo"],
    });
    expect(JSON.stringify(out)).not.toContain("SENTINEL");
  });

  test("a legacy single-account hosts.yml gets NO --user (older gh rejects it)", async () => {
    const h = harness();
    await adoptLocalAuth(
      { source: "gh", replace: false },
      h.deps({ hosts: "github.com:\n    user: octocat\n" }),
    );
    expect(h.spawned).toContainEqual(["gh", "auth", "token", "--hostname", "github.com"]);
  });

  test("an account the finding no longer lists → ERR_LOCAL_AUTH_SOURCE_CHANGED, no gate", async () => {
    const h = harness();
    await expect(
      adoptLocalAuth({ source: "gh", account: "gone", replace: false }, h.deps()),
    ).rejects.toThrow(/ERR_LOCAL_AUTH_SOURCE_CHANGED/);
    expect(h.gated).toEqual([]);
  });

  test("already configured without replace → ERR_LOCAL_AUTH_ALREADY_CONFIGURED, no gate", async () => {
    const h = harness();
    await expect(
      adoptLocalAuth({ source: "gh", replace: false }, h.deps({ configured: true })),
    ).rejects.toThrow(/ERR_LOCAL_AUTH_ALREADY_CONFIGURED/);
    expect(h.gated).toEqual([]);
  });

  test("gh auth token failing → ERR_LOCAL_AUTH_SOURCE_UNAVAILABLE, nothing authenticated", async () => {
    const h = harness();
    const run: RunCli = async () => ({ ok: false, stdout: "", stderr: "no token", code: 1 });
    await expect(adoptLocalAuth({ source: "gh", replace: false }, h.deps({ run }))).rejects.toThrow(
      /ERR_LOCAL_AUTH_SOURCE_UNAVAILABLE/,
    );
    expect(h.authed).toEqual([]);
  });

  test("gh printing something that is not a token is refused and never echoed", async () => {
    const h = harness();
    const run: RunCli = async () => ({
      ok: true,
      stdout: "not a token SENTINEL\n",
      stderr: "",
      code: 0,
    });
    const err = await adoptLocalAuth({ source: "gh", replace: false }, h.deps({ run })).catch(
      (e: unknown) => e,
    );
    expect(String(err)).toContain("ERR_LOCAL_AUTH_SOURCE_UNAVAILABLE");
    expect(String(err)).not.toContain("SENTINEL");
    expect(h.authed).toEqual([]);
  });

  test("only a *.ghe.com login → ERR_LOCAL_AUTH_UNSUPPORTED", async () => {
    const h = harness();
    await expect(
      adoptLocalAuth(
        { source: "gh", replace: false },
        h.deps({ hosts: "acme.ghe.com:\n    user: me\n" }),
      ),
    ).rejects.toThrow(/ERR_LOCAL_AUTH_UNSUPPORTED/);
    expect(h.gated).toEqual([]);
  });
});

describe("adoptLocalAuth: remaining edges", () => {
  test("a stored GitHub api base that is not a URL is described without echoing it", async () => {
    const h = harness();
    await adoptLocalAuth(
      { source: "gh", account: "octocat", replace: true },
      h.deps({ configured: true, githubApiBase: "not a url ::" }),
    );
    const summary = String(h.gated[0]?.payload?.["summary"]);
    expect(summary).toContain("a configured GitHub Enterprise Server");
    expect(summary).not.toContain("not a url");
  });

  test("a hosts.yml that lists no login at all is refused as unavailable, and gates nothing", async () => {
    const h = harness();
    await expect(
      adoptLocalAuth({ source: "gh", replace: false }, h.deps({ hosts: "" })),
    ).rejects.toThrow(/ERR_LOCAL_AUTH_SOURCE_UNAVAILABLE/);
    expect(h.gated).toEqual([]);
    expect(h.authed).toEqual([]);
  });
});
