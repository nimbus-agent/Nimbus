/**
 * listFirstPartyServerTools: one first-party server's raw tools. Every guard is tested against the
 * ensure seams: a refused service must never reach its slot's `ensure*Running`, and never another
 * slot's.
 */
import { describe, expect, test } from "bun:test";

import type { MCPClient } from "@mastra/mcp";
import { serviceOf } from "../../engine/service-of.ts";
import { createMockVault } from "../../vault/mock.ts";
import { CONNECTOR_WRITE_ROWS } from "../connector-writes/index.ts";
import { isModelOfferableRow } from "../connector-writes/model-offerable.ts";
import { LAZY_MESH } from "./keys.ts";
import { LazyConnectorMesh } from "./mesh.ts";
import { SERVICE_CREDENTIAL_SERVICES } from "./service-credential.ts";
import {
  ARGO,
  driveOnly,
  GOOGLE_TOOLS,
  SCHEMA,
  setupMeshFirstPartyListingTests,
} from "./testing/mesh-first-party-listing.test-helpers.ts";

const fixture = setupMeshFirstPartyListingTests();
const { makePaths, build } = fixture;

const ARGO_TOOLS = {
  argocd_app_sync: { description: "sync", inputSchema: SCHEMA, execute: async () => ({}) },
  flux_reconcile: { description: "foreign", execute: async () => ({}) },
};

describe("listFirstPartyServerTools", () => {
  test("a configured, allowed service lists its raw entries (inputSchema kept), foreign keys filtered", async () => {
    const { m, ensures } = await build({
      secrets: ARGO,
      slots: { [LAZY_MESH.phase3Bundle]: ARGO_TOOLS },
    });
    const out = await m.listFirstPartyServerTools("argocd");
    expect(Object.keys(out ?? {})).toEqual(["argocd_app_sync"]);
    const entry = out?.["argocd_app_sync"] as { inputSchema: unknown } | undefined;
    expect(entry?.inputSchema).toEqual(SCHEMA);
    // The listed `execute` closure would dispatch around the executor chokepoint: never handed out.
    expect(
      Object.keys((out?.["argocd_app_sync"] ?? {}) as object).sort((x, y) => x.localeCompare(y)),
    ).toEqual(["description", "inputSchema"]);
    expect(ensures()).toBe(1);
  });

  // The flag services run in the phase-3 bundle: listed through the spawner's own credential check.
  const UNLEASH = { "unleash.api_url": "https://u.example.com", "unleash.token": "v" };
  for (const [service, secrets, tool] of [
    ["launchdarkly", { "launchdarkly.token": "v" }, "launchdarkly_flag_toggle"],
    ["flagsmith", { "flagsmith.token": "v" }, "flagsmith_feature_state_set"],
    ["unleash", UNLEASH, "unleash_feature_toggle"],
    ["split", { "split.api_key": "v" }, "split_kill"],
  ] as const) {
    test(`${service}: configured lists its phase-3 slot and ensures the bundle; unconfigured lists nothing`, async () => {
      const slots = {
        [LAZY_MESH.phase3Bundle]: {
          [tool]: { description: "w", inputSchema: SCHEMA, execute: async () => ({}) },
        },
      };
      const on = await build({ secrets, slots });
      const out = await on.m.listFirstPartyServerTools(service);
      expect(Object.keys(out ?? {})).toEqual([tool]);
      expect(on.calls).toEqual(["ensurePhase3BundleRunning"]);
      expect(on.m.toolsGenerationFor(service)).toBeGreaterThanOrEqual(0);

      const off = await build({ secrets: {}, slots });
      expect(await off.m.listFirstPartyServerTools(service)).toBeUndefined();
      expect(off.m.toolsGenerationFor(service)).toBe(-1);
      expect(off.ensures()).toBe(0);
    });
  }

  test("a policy-blocked service whose credentials ARE present spawns nothing", async () => {
    const asked: string[] = [];
    const { m, ensures } = await build({
      secrets: ARGO,
      slots: { [LAZY_MESH.phase3Bundle]: ARGO_TOOLS },
      allowed: (s) => {
        asked.push(s);
        return false;
      },
    });
    expect(await m.listFirstPartyServerTools("argocd")).toBeUndefined();
    expect(asked).toEqual(["argocd"]);
    expect(ensures()).toBe(0);
  });

  test("an unconfigured service inside an already-running bundle returns undefined", async () => {
    // flux has no credentials; the bundle is up (for argocd) and lists flux tools.
    const { m, ensures } = await build({
      secrets: ARGO,
      slots: { [LAZY_MESH.phase3Bundle]: ARGO_TOOLS },
    });
    expect(await m.listFirstPartyServerTools("flux")).toBeUndefined();
    expect(m.toolsGenerationFor("flux")).toBe(-1);
    expect(ensures()).toBe(0);
  });

  test("a service with write rows but no map entry fails closed, even inside a running bundle", async () => {
    // Outside the listing map (the only way in) nothing is listed: `datadog` has no write rows, no entry.
    const { m, ensures } = await build({
      secrets: { "datadog.api_key": "u" },
      slots: {
        [LAZY_MESH.bitbucket]: { datadog_datadog_pr_merge: { inputSchema: SCHEMA } },
      },
    });
    for (const s of ["datadog", "not_a_service"]) {
      expect(await m.listFirstPartyServerTools(s), s).toBeUndefined();
      expect(m.toolsGenerationFor(s), s).toBe(-1);
    }
    expect(ensures()).toBe(0);
  });

  test("a service without write rows, and user-MCP / extension ids, return undefined", async () => {
    const { m, ensures } = await build({
      secrets: ARGO,
      slots: { [LAZY_MESH.phase3Bundle]: ARGO_TOOLS },
    });
    for (const s of [
      "datadog",
      "discord",
      "mcp_demo",
      "ext_demo",
      "",
      "__proto__",
      "constructor",
    ]) {
      expect(await m.listFirstPartyServerTools(s), s).toBeUndefined();
      expect(m.toolsGenerationFor(s), s).toBe(-1);
    }
    expect(ensures()).toBe(0);
  });
});

describe("every model-offerable write's service can be listed", () => {
  test("it is in the explicit listing map and has a credential check, so the door never says 'not listed' for a shipped row", () => {
    const m = new LazyConnectorMesh(makePaths(), createMockVault(), {});
    fixture.mesh = m;
    const listing = (
      m as unknown as { firstPartyListing: Readonly<Record<string, { slot: string }>> }
    ).firstPartyListing;
    const offerable = CONNECTOR_WRITE_ROWS.filter(isModelOfferableRow);
    expect(offerable.length).toBeGreaterThan(0);
    for (const r of offerable) {
      const service = serviceOf(r.actionType);
      expect(
        Object.hasOwn(listing, service),
        `${r.toolId}: ${service} is not in the listing map`,
      ).toBe(true);
      // A phase-3 bundle service is checked by its spawner's adder; others need a service-credential.ts predicate.
      const bundled = listing[service]?.slot === LAZY_MESH.phase3Bundle;
      expect(
        bundled || SERVICE_CREDENTIAL_SERVICES.includes(service),
        `${r.toolId}: ${service} has no credential predicate`,
      ).toBe(true);
    }
  });
});

describe("toolsGenerationFor: a per-slot generation", () => {
  type Private = {
    setLazyClient(key: string, client: MCPClient): void;
    stopLazyClient(key: string): Promise<void>;
  };
  const fakeClient = (tools: Record<string, unknown> = {}) =>
    ({
      listTools: () => Promise.resolve(tools),
      disconnect: () => Promise.resolve(),
    }) as unknown as MCPClient;

  const TABLEAU = {
    "tableau.server_url": "https://t.example.com",
    "tableau.site_content_url": "s",
    "tableau.pat_name": "n",
    "tableau.pat_secret": "x",
  };

  test("spawning or stopping ANOTHER slot leaves the listing slot's generation unchanged", async () => {
    const { m } = await build({ secrets: ARGO, slots: { [LAZY_MESH.phase3Bundle]: ARGO_TOOLS } });
    const p = m as unknown as Private;
    await m.listFirstPartyServerTools("argocd");
    expect(m.toolsGenerationFor("argocd")).toBe(0);
    p.setLazyClient(LAZY_MESH.discord, fakeClient());
    await p.stopLazyClient(LAZY_MESH.discord);
    expect(m.toolsGenerationFor("argocd")).toBe(0);
    // The global epoch DID move: that is exactly what the door must not key on.
    expect(m.getToolsEpoch()).toBeGreaterThan(0);
  });

  test("spawning or stopping the listing slot itself bumps the hosted service's generation", async () => {
    const { m } = await build({ secrets: ARGO });
    const p = m as unknown as Private;
    p.setLazyClient(LAZY_MESH.phase3Bundle, fakeClient(ARGO_TOOLS));
    await m.listFirstPartyServerTools("argocd");
    expect(m.toolsGenerationFor("argocd")).toBe(1);
    await p.stopLazyClient(LAZY_MESH.phase3Bundle);
    expect(m.toolsGenerationFor("argocd")).toBe(2);
  });

  test("wave-2 slots are isolated: the Google bundle restarting leaves github's generation alone", async () => {
    const { m } = await build({ secrets: { ...driveOnly(), "github.pat": "p" } });
    const p = m as unknown as Private;
    p.setLazyClient(LAZY_MESH.googleBundle, fakeClient(GOOGLE_TOOLS));
    p.setLazyClient(LAZY_MESH.github, fakeClient({ github_github_issue_create: {} }));
    await m.listFirstPartyServerTools("google_drive");
    await m.listFirstPartyServerTools("github");
    expect(m.toolsGenerationFor("google_drive")).toBe(1);
    expect(m.toolsGenerationFor("github")).toBe(1);
    await p.stopLazyClient(LAZY_MESH.googleBundle);
    expect(m.toolsGenerationFor("google_drive")).toBe(2);
    expect(m.toolsGenerationFor("github")).toBe(1);
  });

  test("a mapped service is -1 until a listing confirms it; unmapped ids are always -1, never NaN", async () => {
    const { m } = await build({ secrets: { ...ARGO, ...TABLEAU, "github.pat": "p" } });
    for (const s of [
      "argocd",
      "tableau",
      "github",
      "gmail",
      "bitbucket",
      "aws",
      "mcp_x",
      "__proto__",
    ]) {
      expect(m.toolsGenerationFor(s), s).toBe(-1);
    }
  });
});
