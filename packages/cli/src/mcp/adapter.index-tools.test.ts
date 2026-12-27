/** The read-only index tools: which there are, and what each one sends to the gateway. */

import { describe, expect, it, test } from "bun:test";
import { type AdapterDeps, TOOL_SPECS } from "./adapter.ts";
import { fakeClient, recordingDeps, spec } from "./testing/adapter.test-helpers.ts";

describe("TOOL_SPECS", () => {
  it("exposes exactly the twenty-two read-only tools", () => {
    expect(TOOL_SPECS.map((t) => t.name).sort((a, b) => a.localeCompare(b))).toEqual(
      [
        "assessImpact",
        "checkResourceUsage",
        "explainWhy",
        "findConflicts",
        "findDecisions",
        "findDeploymentsWithoutIncident",
        "findExpert",
        "findOwners",
        "findPeopleWithoutReviews",
        "findPrsNotTouching",
        "getCatchup",
        "getConnectorStatus",
        "getDoraMetrics",
        "getGlossary",
        "getPeerContext",
        "getRecentDeployments",
        "getRecentIncidents",
        "getRecentPullRequests",
        "getServiceExcellence",
        "getTeamHuddle",
        "peekWhy",
        "searchIndex",
      ].sort((a, b) => a.localeCompare(b)),
    );
  });

  it("searchIndex maps to index.searchRanked with clamped limit and contextChunks 0", async () => {
    const { deps, calls } = recordingDeps({
      result: [{ name: "n", service: "github", indexedType: "pr", score: 1 }],
    });
    const res = await spec("searchIndex").run(deps, {
      query: "login bug",
      service: "github",
      limit: 1000,
    });
    expect(calls[0]).toEqual({
      method: "index.searchRanked",
      params: {
        name: "login bug",
        limit: 50,
        semantic: true,
        contextChunks: 0,
        envelope: true,
        service: "github",
      },
    });
    expect(res.isError).toBeUndefined();
    expect(res.content[0]?.text).toContain('"type": "pr"');
    // Nothing to disclose on a bare-array (pre-envelope) answer, so no extra block.
    expect(res.content).toHaveLength(1);
  });

  it("searchIndex adds the gateway's retrieval notes as a separate block, rows unchanged", async () => {
    const { deps } = recordingDeps({
      result: {
        items: [{ name: "n", service: "github", indexedType: "pr", score: 1 }],
        retrieval: { vectorRanked: false, reason: "warming", partial: null, backfill: null },
        notes: [
          "semantic ranking unavailable (the embedding model is still loading) — keyword-only results",
        ],
      },
    });
    const res = await spec("searchIndex").run(deps, { query: "login bug" });
    expect(res.content[0]?.text).toContain('"type": "pr"');
    expect(JSON.parse(res.content[0]?.text ?? "") as unknown).toHaveLength(1);
    expect(res.content[1]?.text).toBe(
      "note: semantic ranking unavailable (the embedding model is still loading) — keyword-only results",
    );
  });

  it("getRecentPullRequests browses itemType pr by recency", async () => {
    const { deps, calls } = recordingDeps({ result: [] });
    await spec("getRecentPullRequests").run(deps, {});
    expect(calls[0]).toEqual({
      method: "index.searchRanked",
      params: {
        name: "",
        limit: 20,
        semantic: false,
        contextChunks: 0,
        envelope: true,
        itemType: "pr",
      },
    });
  });

  it("getRecentIncidents and getRecentDeployments pin their itemType", async () => {
    const inc = recordingDeps({ result: [] });
    await spec("getRecentIncidents").run(inc.deps, { service: "pagerduty" });
    expect(inc.calls[0]?.params).toMatchObject({ itemType: "incident", service: "pagerduty" });

    const dep = recordingDeps({ result: [] });
    await spec("getRecentDeployments").run(dep.deps, {});
    expect(dep.calls[0]?.params).toMatchObject({ itemType: "deployment" });
  });

  it("getConnectorStatus calls connector.listStatus and passes the result through", async () => {
    const { deps, calls } = recordingDeps({ result: [{ service: "github", health: "healthy" }] });
    const res = await spec("getConnectorStatus").run(deps, {});
    expect(calls[0]?.method).toBe("connector.listStatus");
    expect(res.content[0]?.text).toContain("healthy");
  });

  it("getDoraMetrics calls metrics.dora with service and since", async () => {
    const { deps, calls } = recordingDeps({ result: { deploymentFrequency: null } });
    await spec("getDoraMetrics").run(deps, { service: "payments", since: "30d" });
    expect(calls[0]).toEqual({
      method: "metrics.dora",
      params: { service: "payments", since: "30d" },
    });
  });

  it("returns an isError result with guidance when the Gateway is down", async () => {
    const { deps } = recordingDeps({ fail: "down" });
    const res = await spec("searchIndex").run(deps, { query: "x" });
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("nimbus start");
  });

  it("returns an isError result (not a throw) on a dropped connection", async () => {
    const { deps } = recordingDeps({ result: [], fail: "drop" });
    const res = await spec("searchIndex").run(deps, { query: "x" });
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("nimbus start");
  });
});

describe("runTool error branches", () => {
  it("returns isError with 'Nimbus: ...' when getClient throws a non-GatewayUnavailableError Error", async () => {
    const deps: AdapterDeps = {
      getClient: async () => {
        throw new Error("some internal failure");
      },
    };
    // Use the searchIndex tool's run which calls runTool internally
    const res = await spec("searchIndex").run(deps, { query: "x" });
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toBe("Nimbus: some internal failure");
  });

  it("returns isError with String(e) when getClient throws a non-Error value", async () => {
    const deps: AdapterDeps = {
      getClient: async () => {
        throw "raw string error";
      },
    };
    const res = await spec("searchIndex").run(deps, { query: "x" });
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toBe("Nimbus: raw string error");
  });

  it("returns isError with 'Nimbus: ...' when fn throws a non-disconnect Error", async () => {
    const client = fakeClient(async () => {
      throw new Error("Method not found");
    });
    const deps: AdapterDeps = { getClient: async () => client };
    const res = await spec("getConnectorStatus").run(deps, {});
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toBe("Nimbus: Method not found");
  });

  it("returns isError with String(e) when fn throws a non-Error, non-disconnect value", async () => {
    const client = fakeClient(async () => {
      throw 12345;
    });
    const deps: AdapterDeps = { getClient: async () => client };
    const res = await spec("getConnectorStatus").run(deps, {});
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toBe("Nimbus: 12345");
  });
});

describe("TOOL_SPECS — additional branch arms", () => {
  it("searchIndex treats semantic=false as false (not truthy default)", async () => {
    const { deps, calls } = recordingDeps({ result: [] });
    await spec("searchIndex").run(deps, { query: "test", semantic: false });
    // semantic: optBool(args, "semantic") !== false => false !== false => false
    expect(calls[0]?.params).toMatchObject({ semantic: false });
  });

  it("searchIndex defaults semantic to true when semantic is absent", async () => {
    const { deps, calls } = recordingDeps({ result: [] });
    await spec("searchIndex").run(deps, { query: "test" });
    // undefined !== false => true
    expect(calls[0]?.params).toMatchObject({ semantic: true });
  });

  it("searchIndex uses empty string when query is not a string", async () => {
    const { deps, calls } = recordingDeps({ result: [] });
    // optString(args, "query") returns undefined -> ?? ""
    await spec("searchIndex").run(deps, { query: 42 });
    expect(calls[0]?.params).toMatchObject({ name: "" });
  });

  it("searchIndex omits itemType from params when not provided", async () => {
    const { deps, calls } = recordingDeps({ result: [] });
    await spec("searchIndex").run(deps, { query: "x" });
    const params = calls[0]?.params as Record<string, unknown>;
    expect(params).not.toHaveProperty("itemType");
  });

  it("searchIndex includes itemType in params when provided", async () => {
    const { deps, calls } = recordingDeps({ result: [] });
    await spec("searchIndex").run(deps, { query: "x", itemType: "pr" });
    const params = calls[0]?.params as Record<string, unknown>;
    expect(params["itemType"]).toBe("pr");
  });

  it("searchIndex omits service from params when not provided", async () => {
    const { deps, calls } = recordingDeps({ result: [] });
    await spec("searchIndex").run(deps, { query: "x" });
    const params = calls[0]?.params as Record<string, unknown>;
    expect(params).not.toHaveProperty("service");
  });

  it("getRecentPullRequests omits service when not provided", async () => {
    const { deps, calls } = recordingDeps({ result: [] });
    await spec("getRecentPullRequests").run(deps, {});
    const params = calls[0]?.params as Record<string, unknown>;
    expect(params).not.toHaveProperty("service");
  });

  it("getRecentPullRequests includes service when provided", async () => {
    const { deps, calls } = recordingDeps({ result: [] });
    await spec("getRecentPullRequests").run(deps, { service: "github" });
    const params = calls[0]?.params as Record<string, unknown>;
    expect(params["service"]).toBe("github");
  });

  it("getDoraMetrics omits 'since' from params when not provided", async () => {
    const { deps, calls } = recordingDeps({ result: { deploymentFrequency: null } });
    await spec("getDoraMetrics").run(deps, { service: "payments" });
    const params = calls[0]?.params as Record<string, unknown>;
    expect(params).not.toHaveProperty("since");
    expect(params["service"]).toBe("payments");
  });

  it("getDoraMetrics falls back to empty string service when service is missing", async () => {
    const { deps, calls } = recordingDeps({ result: {} });
    // optString(args, "service") returns undefined -> ?? ""
    await spec("getDoraMetrics").run(deps, {});
    const params = calls[0]?.params as Record<string, unknown>;
    expect(params["service"]).toBe("");
  });
});

test("findPrsNotTouching forwards notTouching and pins the pr type", async () => {
  const { deps, calls } = recordingDeps({
    result: {
      items: [],
      meta: { limit: 50, total: 0 },
      gaps: { excludedNoCoverage: 0, excludedTruncated: 0 },
    },
  });
  const out = await spec("findPrsNotTouching").run(deps, {
    pathGlob: "tests/**",
    service: "github",
  });
  expect(calls[0]?.method).toBe("index.queryItems");
  expect(calls[0]?.params).toMatchObject({
    services: ["github"],
    types: ["pr"],
    notTouching: "tests/**",
  });
  expect(out.isError).toBeUndefined();
});

test("findPrsNotTouching omits services when service is not supplied", async () => {
  const { deps, calls } = recordingDeps({
    result: {
      items: [],
      meta: { limit: 50, total: 0 },
      gaps: { excludedNoCoverage: 0, excludedTruncated: 0 },
    },
  });
  await spec("findPrsNotTouching").run(deps, { pathGlob: "tests/**" });
  const params = calls[0]?.params as Record<string, unknown>;
  expect("services" in params).toBe(false);
});

test("findPrsNotTouching returns a refusal document intact to the MCP caller", async () => {
  const { deps } = recordingDeps({
    result: {
      status: "refused",
      reason: "missing_substrate",
      message: "no PR file-coverage data is indexed",
      remediation: "sync a connector",
    },
  });
  const out = await spec("findPrsNotTouching").run(deps, { pathGlob: "tests/**" });
  const text = out.content[0]?.text ?? "";
  expect(text).toContain("missing_substrate");
  expect(text).toContain("sync a connector");
});

test("findDeploymentsWithoutIncident forwards noDownstreamIncident and pins the deployment type", async () => {
  const { deps, calls } = recordingDeps({
    result: { items: [], meta: { limit: 50, total: 0 }, gaps: { excludedNoGraphEntity: 0 } },
  });
  await spec("findDeploymentsWithoutIncident").run(deps, { service: "circleci" });
  expect(calls[0]?.method).toBe("index.queryItems");
  expect(calls[0]?.params).toMatchObject({
    services: ["circleci"],
    types: ["deployment"],
    noDownstreamIncident: true,
  });
});

test("findDeploymentsWithoutIncident returns a refusal document intact to the MCP caller", async () => {
  const { deps } = recordingDeps({
    result: {
      status: "refused",
      reason: "missing_substrate",
      message: "no deployment-to-incident correlation is indexed",
      remediation: "sync a connector",
    },
  });
  const out = await spec("findDeploymentsWithoutIncident").run(deps, {});
  const text = out.content[0]?.text ?? "";
  expect(text).toContain("missing_substrate");
  expect(text).toContain("sync a connector");
});

test("findPeopleWithoutReviews forwards notReviewed and converts sinceDays to sinceMs at the boundary", async () => {
  const { deps, calls } = recordingDeps({
    result: { people: [], gaps: { excludedNoGraphEntity: 0 } },
  });
  const before = Date.now();
  await spec("findPeopleWithoutReviews").run(deps, { sinceDays: 7 });
  const after = Date.now();
  expect(calls[0]?.method).toBe("people.list");
  const params = calls[0]?.params as Record<string, unknown>;
  expect(params["notReviewed"]).toBe(true);
  const sinceMs = params["sinceMs"] as number;
  expect(sinceMs).toBeGreaterThanOrEqual(before - 7 * 86_400_000);
  expect(sinceMs).toBeLessThanOrEqual(after - 7 * 86_400_000);
  expect("service" in params).toBe(false);
});

test("findPeopleWithoutReviews omits sinceMs when sinceDays is not supplied", async () => {
  const { deps, calls } = recordingDeps({
    result: { people: [], gaps: { excludedNoGraphEntity: 0 } },
  });
  await spec("findPeopleWithoutReviews").run(deps, {});
  const params = calls[0]?.params as Record<string, unknown>;
  expect("sinceMs" in params).toBe(false);
});

test("findPeopleWithoutReviews returns a refusal document naming the time window remediation", async () => {
  const { deps } = recordingDeps({
    result: {
      status: "refused",
      reason: "missing_substrate",
      message: "no review activity is indexed for the window",
      remediation: "widen the time window",
    },
  });
  const out = await spec("findPeopleWithoutReviews").run(deps, { sinceDays: 1 });
  const text = out.content[0]?.text ?? "";
  expect(text).toContain("missing_substrate");
  expect(text).toContain("widen the time window");
});
