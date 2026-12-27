/** The dispatcher's one-connector listing: an approval starts its own connector and no other (B100). */
import { describe, expect, test } from "bun:test";
import type { MCPClient } from "@mastra/mcp";
import { LazyDrainTracker } from "./drain.ts";
import { LAZY_MESH } from "./keys.ts";
import type { LazyConnectorMesh } from "./mesh.ts";
import type { LazyMcpSlot } from "./slot.ts";
import {
  setupMeshFirstPartyListingTests,
  slotWith,
} from "./testing/mesh-first-party-listing.test-helpers.ts";

const { build } = setupMeshFirstPartyListingTests();

const tool = (answer: string) => ({ execute: async () => answer });
const JIRA = { jira_jira_issue_create: tool("jira") };
const slotsOf = (m: LazyConnectorMesh): Map<string, LazyMcpSlot> =>
  (m as unknown as { lazySlots: Map<string, LazyMcpSlot> }).lazySlots;

/** A slot whose listing runs `during` first. */
function slotListing(tools: Record<string, unknown>, during: () => Promise<void>): LazyMcpSlot {
  const client = {
    listTools: async () => {
      await during();
      return tools;
    },
    disconnect: () => Promise.resolve(),
  };
  return {
    client: client as unknown as MCPClient,
    idleTimer: undefined,
    drain: new LazyDrainTracker(),
  };
}

describe("listFirstPartyToolsForDispatcher", () => {
  test("starts and lists the service's own slot only, and keeps its own server's tools", async () => {
    const { m, calls } = await build({
      slots: {
        [LAZY_MESH.jira]: JIRA,
        [LAZY_MESH.github]: {
          github_github_issue_create: tool("github"),
          github_actions_gha_run_trigger: tool("actions"),
        },
      },
    });
    const jira = await m.listFirstPartyToolsForDispatcher("jira");
    expect(Object.keys(jira ?? {})).toEqual(["jira_jira_issue_create"]);
    expect(await jira?.["jira_jira_issue_create"]?.execute?.({})).toBe("jira");
    expect(Object.keys((await m.listFirstPartyToolsForDispatcher("github")) ?? {})).toEqual([
      "github_github_issue_create",
    ]);
    expect(calls).toEqual(["ensureJiraRunning", "ensureGithubRunning"]);
    // The model door's own record is not touched.
    expect(m.toolsGenerationFor("jira")).toBe(-1);
  });

  test("a service that org policy blocks starts nothing, iac and kubernetes too", async () => {
    const { m, ensures } = await build({
      allowed: () => false,
      slots: { [LAZY_MESH.jira]: JIRA },
    });
    for (const service of ["jira", "iac", "kubernetes"]) {
      expect(await m.listFirstPartyToolsForDispatcher(service), service).toEqual({});
    }
    expect(ensures()).toBe(0);
  });

  test("Obsidian, which the org's list does not govern, is listed under one that omits it", async () => {
    const { m } = await build({
      allowed: () => false,
      slots: { [LAZY_MESH.obsidian]: { obsidian_obsidian_daily_note_append: tool("ok") } },
    });
    expect(Object.keys((await m.listFirstPartyToolsForDispatcher("obsidian")) ?? {})).toEqual([
      "obsidian_obsidian_daily_note_append",
    ]);
  });

  test("iac, kubernetes and an unmapped service ask for the whole listing", async () => {
    const { m, ensures } = await build({});
    for (const service of ["iac", "kubernetes", "fastmail", "constructor"]) {
      expect(await m.listFirstPartyToolsForDispatcher(service), service).toBeUndefined();
    }
    expect(ensures()).toBe(0);
  });

  test("nothing runs for the service: no tools, and no error", async () => {
    const { m, calls } = await build({});
    expect(await m.listFirstPartyToolsForDispatcher("onedrive")).toEqual({});
    expect(calls).toEqual(["ensureMicrosoftBundleRunning"]);
  });

  test("PagerDuty with a token and no from_email still reads", async () => {
    const { m } = await build({
      secrets: { "pagerduty.api_token": "t" },
      slots: { [LAZY_MESH.pagerduty]: { pagerduty_pd_incident_get: tool("read") } },
    });
    const tools = await m.listFirstPartyToolsForDispatcher("pagerduty");
    expect(await tools?.["pagerduty_pd_incident_get"]?.execute?.({})).toBe("read");
  });

  test("a slot replaced while it is listed is listed again, and the new client runs the call", async () => {
    const { m, calls } = await build({});
    const old = { jira_jira_issue_create: tool("old") };
    slotsOf(m).set(
      LAZY_MESH.jira,
      slotListing(old, async () =>
        slotWith(m, LAZY_MESH.jira, { jira_jira_issue_create: tool("new") }),
      ),
    );
    const tools = await m.listFirstPartyToolsForDispatcher("jira");
    expect(await tools?.["jira_jira_issue_create"]?.execute?.({})).toBe("new");
    expect(calls).toEqual(["ensureJiraRunning", "ensureJiraRunning"]);
  });

  test("the old client's error does not matter when the slot was replaced; twice replaced fails", async () => {
    const { m } = await build({});
    const replaceForEver = (): LazyMcpSlot =>
      slotListing(JIRA, async () => {
        slotsOf(m).set(LAZY_MESH.jira, replaceForEver());
        throw new Error("disconnected");
      });
    slotsOf(m).set(LAZY_MESH.jira, replaceForEver());
    await expect(m.listFirstPartyToolsForDispatcher("jira")).rejects.toThrow("was restarted");
  });

  test("a listing that fails on a slot that is still there is the caller's error", async () => {
    const { m } = await build({});
    slotsOf(m).set(
      LAZY_MESH.jira,
      slotListing(JIRA, () => Promise.reject(new Error("no answer"))),
    );
    await expect(m.listFirstPartyToolsForDispatcher("jira")).rejects.toThrow("no answer");
    expect(slotsOf(m).get(LAZY_MESH.jira)?.drain.count).toBe(0);
  });

  test("the slot is held open while it is listed and while a call runs", async () => {
    const { m } = await build({});
    const held: number[] = [];
    const count = (): number => slotsOf(m).get(LAZY_MESH.jira)?.drain.count ?? -1;
    const run = async (): Promise<void> => {
      held.push(count());
    };
    slotsOf(m).set(LAZY_MESH.jira, slotListing({ jira_jira_issue_create: { execute: run } }, run));
    const tools = await m.listFirstPartyToolsForDispatcher("jira");
    held.push(count());
    await tools?.["jira_jira_issue_create"]?.execute?.({});
    expect(held).toEqual([1, 0, 1]);
    expect(count()).toBe(0);
  });
});
