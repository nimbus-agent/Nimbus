// The check of a user server's tool against its approved definition, before and after the owner's answer.
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MCPClient } from "@mastra/mcp";

import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import type { PlatformPaths } from "../../platform/paths.ts";
import { testProfileFolders } from "../../testing/platform-folders.ts";
import { createMockVault } from "../../vault/mock.ts";
import { LazyDrainTracker } from "../lazy-mesh/drain.ts";
import { userMcpMeshKey } from "../lazy-mesh/keys.ts";
import { LazyConnectorMesh } from "../lazy-mesh/mesh.ts";
import type { LazyMcpSlot } from "../lazy-mesh/slot.ts";
import { deleteUserMcpConnector } from "../user-mcp-store.ts";
import { createAgentDoor, DEFINITION_REFUSALS } from "./agent-door-runtime.ts";
import { definitionSha256 } from "./definition-hash.ts";
import {
  getDoorApproval,
  markDoorToolSuspended,
  removeDoorApprovals,
  upsertDoorApprovals,
} from "./door-approval-store.ts";
import {
  entry,
  listing,
  REGISTERED_AT,
  setupAgentDoorUserMcpTests,
} from "./testing/agent-door-runtime.user-mcp.test-helpers.ts";

const fixture = setupAgentDoorUserMcpTests();
const { approve, door, register, suspendAudits, userMcpPolicy } = fixture;

describe("verifyDefinition for an mcp_* type (D-3)", () => {
  const E = entry();
  const setup = (e: unknown = E) => {
    register("mcp_x");
    approve("mcp_x", "append", e);
  };

  test("an unchanged listing is ok; the lister is asked for that server only; the first-party lister is never used", async () => {
    setup();
    fixture.listings["mcp_x"] = listing("mcp_x", { append: E });
    expect(await door().verifyDefinition("mcp_x.append")).toEqual({ ok: true });
    expect(fixture.userListCalls).toEqual(["mcp_x"]);
    expect(fixture.firstPartyListCalls).toEqual([]);
    expect(suspendAudits()).toBe(0);
  });

  test("the hash is the shared definitionSha256 of the listed entry (reuse, no second function)", async () => {
    setup();
    const stored = getDoorApproval(fixture.db, "agent", "mcp_x", "append")?.definitionSha256;
    expect(stored).toBe(definitionSha256("append", E));
  });

  test("a one-byte change of the description suspends: ERR_AGENT_TOOL_SUSPENDED, marked, ONE audit row across three observers", async () => {
    setup();
    fixture.listings["mcp_x"] = listing("mcp_x", { append: entry("adds a note.") });
    const d = door();
    for (let i = 0; i < 3; i++) {
      expect(await d.verifyDefinition("mcp_x.append")).toMatchObject({
        ok: false,
        code: "ERR_AGENT_TOOL_SUSPENDED",
      });
    }
    expect(getDoorApproval(fixture.db, "agent", "mcp_x", "append")?.suspendedAt).not.toBeNull();
    expect(suspendAudits()).toBe(1);
    // The later two never listed: a suspended approval is refused before any listing.
    expect(fixture.userListCalls).toHaveLength(1);
  });

  test("a change inside a schema keyword the offer sanitiser drops (pattern) suspends too", async () => {
    const withPattern = (p: string) =>
      entry("d", { type: "object", properties: { text: { type: "string", pattern: p } } });
    setup(withPattern("^a+$"));
    fixture.listings["mcp_x"] = listing("mcp_x", { append: withPattern("^b+$") });
    expect(await door().verifyDefinition("mcp_x.append")).toMatchObject({
      ok: false,
      code: "ERR_AGENT_TOOL_SUSPENDED",
    });
    expect(suspendAudits()).toBe(1);
  });

  test("a present description that is not a string, or an unreadable schema, is unreadable: suspended with a NULL observed hash", async () => {
    for (const bad of [
      { description: null, inputSchema: E && (E as { inputSchema: unknown }).inputSchema },
      { description: 5, inputSchema: (E as { inputSchema: unknown }).inputSchema },
      { description: "adds a note", inputSchema: 5 },
    ]) {
      fixture.db.close();
      fixture.db = new Database(":memory:");
      runIndexedSchemaMigrations(fixture.db, 97);
      setup();
      fixture.listings["mcp_x"] = listing("mcp_x", { append: bad });
      expect(await door().verifyDefinition("mcp_x.append")).toMatchObject({
        ok: false,
        code: "ERR_AGENT_TOOL_SUSPENDED",
      });
      const a = getDoorApproval(fixture.db, "agent", "mcp_x", "append");
      expect(a?.suspendedAt).not.toBeNull();
      expect(a?.suspendedSha256).toBeNull();
      expect(suspendAudits()).toBe(1);
    }
  });

  test("a tool the listing omits is missing: refused, NO mark and NO audit row", async () => {
    setup();
    fixture.listings["mcp_x"] = listing("mcp_x", { other: E });
    expect(await door().verifyDefinition("mcp_x.append")).toEqual({
      ok: false,
      code: "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
      detail: DEFINITION_REFUSALS.notListed,
    });
    expect(getDoorApproval(fixture.db, "agent", "mcp_x", "append")?.suspendedAt).toBeNull();
    expect(suspendAudits()).toBe(0);
  });

  test("a server that cannot be listed (undefined, a throw, no lister wired) is refused with no mark and no audit row", async () => {
    setup();
    for (const mode of ["none", "reject"] as const) {
      fixture.listings["mcp_x"] = mode;
      expect(await door().verifyDefinition("mcp_x.append")).toEqual({
        ok: false,
        code: "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
        detail: DEFINITION_REFUSALS.unlisted,
      });
    }
    const bare = createAgentDoor({
      db: fixture.db,
      enforcedPolicy: () => ({ capabilitiesDisabled: fixture.policyOff }) as never,
      listServerTools: async () => undefined,
      tribalKbConfig: () => undefined,
      userMcpPolicy,
      isServiceConfigured: async () => true,
      now: () => fixture.clock,
    });
    expect(await bare.verifyDefinition("mcp_x.append")).toMatchObject({ ok: false });
    expect(getDoorApproval(fixture.db, "agent", "mcp_x", "append")?.suspendedAt).toBeNull();
    expect(suspendAudits()).toBe(0);
  });

  test("a re-approval by name clears a suspension and the tool checks ok against the new definition", async () => {
    setup();
    const changed = entry("adds a note, now with a footer");
    fixture.listings["mcp_x"] = listing("mcp_x", { append: changed });
    expect((await door().verifyDefinition("mcp_x.append")).ok).toBe(false);
    approve("mcp_x", "append", changed);
    expect(await door().verifyDefinition("mcp_x.append")).toEqual({ ok: true });
  });

  test("an unapproved tool is refused without calling any lister", async () => {
    register("mcp_x", { model: true });
    fixture.listings["mcp_x"] = listing("mcp_x", { append: E });
    expect(await door().verifyDefinition("mcp_x.append")).toEqual({
      ok: false,
      code: "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
      detail: DEFINITION_REFUSALS.notApproved,
    });
    expect(fixture.userListCalls).toEqual([]);
  });

  test("an unregistered server, an ext_ id and a malformed type call no lister", async () => {
    approve("mcp_gone", "append");
    upsertDoorApprovals(
      fixture.db,
      "agent",
      "ext_x",
      [{ toolId: "tool", definitionSha256: "a".repeat(64) }],
      1,
    );
    const d = door();
    for (const t of ["mcp_gone.append", "ext_x.tool", "mcp_x.a b"]) {
      expect((await d.verifyDefinition(t)).ok, t).toBe(false);
    }
    expect(fixture.userListCalls).toEqual([]);
    expect(fixture.firstPartyListCalls).toEqual([]);
  });

  test("the approval is re-read after the listing: removed, suspended or re-approved meanwhile is judged as it stands", async () => {
    setup();
    let during: () => void = () => {};
    const d = door({
      listUserMcpDefinitions: async () => {
        during();
        return listing("mcp_x", { append: E });
      },
    });
    during = () => removeDoorApprovals(fixture.db, "mcp_x");
    expect(await d.verifyDefinition("mcp_x.append")).toMatchObject({
      ok: false,
      code: "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
      detail: DEFINITION_REFUSALS.notApproved,
    });
    setup2();
    function setup2() {
      approve("mcp_x", "append");
    }
    during = () => {
      const sha = getDoorApproval(fixture.db, "agent", "mcp_x", "append")
        ?.definitionSha256 as string;
      markDoorToolSuspended(fixture.db, "agent", "mcp_x", "append", sha, null, 3);
    };
    expect(await d.verifyDefinition("mcp_x.append")).toMatchObject({
      ok: false,
      code: "ERR_AGENT_TOOL_SUSPENDED",
    });
  });
});

describe("a proposal queued against an earlier registration is refused (R-2, property 5)", () => {
  test("proposedAt older than the server's created_at is refused before any listing; equal or newer passes", async () => {
    register("mcp_x", { createdAt: 500 });
    approve("mcp_x", "append");
    fixture.listings["mcp_x"] = listing("mcp_x", { append: entry() });
    const d = door();
    expect(await d.verifyDefinition("mcp_x.append", 499)).toMatchObject({
      ok: false,
      code: "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
    });
    expect(fixture.userListCalls).toEqual([]);
    expect(await d.verifyDefinition("mcp_x.append", 500)).toEqual({ ok: true });
    expect(await d.verifyDefinition("mcp_x.append", 900)).toEqual({ ok: true });
    // A submit passes none: no comparison.
    expect(await d.verifyDefinition("mcp_x.append")).toEqual({ ok: true });
  });

  test("a registration removed while the listing was in flight refuses", async () => {
    register("mcp_x");
    approve("mcp_x", "append");
    const d = door({
      listUserMcpDefinitions: async () => {
        deleteUserMcpConnector(fixture.db, "mcp_x");
        return listing("mcp_x", { append: entry() });
      },
    });
    expect((await d.verifyDefinition("mcp_x.append")).ok).toBe(false);
  });
});

describe("the check after the owner's answer is bound to what the prompt showed (review round 2)", () => {
  test("an approved call: a lockoff set while the prompt was open refuses after the answer, marks nothing and lists nothing (review round 3)", async () => {
    register("mcp_x", { createdAt: 500 });
    fixture.listings["mcp_x"] = listing("mcp_x", { append: entry() });
    const sha = approve("mcp_x", "append");
    const d = door();
    const shown = { registeredAt: 500, definitionSha256: sha };
    expect(await d.verifyDefinition("mcp_x.append", 600, shown)).toEqual({ ok: true });
    fixture.userListCalls.length = 0;
    const turnOff: Array<() => void> = [
      () => fixture.policyOff.add("mcp_action"),
      () => {
        fixture.userMcpAllowed = false;
      },
      () => {
        fixture.policyThrows = true;
      },
    ];
    for (const off of turnOff) {
      fixture.policyOff.clear();
      fixture.userMcpAllowed = true;
      fixture.policyThrows = false;
      off();
      expect(await d.verifyDefinition("mcp_x.append", 600, shown)).toEqual({
        ok: false,
        code: "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
        detail: DEFINITION_REFUSALS.noLongerAllowed,
      });
    }
    expect(fixture.userListCalls).toEqual([]);
    expect(getDoorApproval(fixture.db, "agent", "mcp_x", "append")?.suspendedAt).toBeNull();
  });

  test("an approved call: a lockoff set while the listing was in flight refuses", async () => {
    register("mcp_x");
    approve("mcp_x", "append");
    const d = door({
      listUserMcpDefinitions: async () => {
        fixture.policyOff.add("mcp_action");
        return listing("mcp_x", { append: entry() });
      },
    });
    expect(await d.verifyDefinition("mcp_x.append")).toMatchObject({
      ok: false,
      detail: DEFINITION_REFUSALS.noLongerAllowed,
    });
    expect(getDoorApproval(fixture.db, "agent", "mcp_x", "append")?.suspendedAt).toBeNull();
  });

  test("a binding on a type that names no tool is refused", async () => {
    expect(
      await door().verifyDefinition("mcp_bad", 600, {
        registeredAt: 1,
        definitionSha256: "a".repeat(64),
      }),
    ).toMatchObject({ ok: false, detail: DEFINITION_REFUSALS.notApproved });
  });

  test("an approved call: another registration or another approved hash refuses, with no mark", async () => {
    register("mcp_x", { createdAt: 500 });
    const sha = approve("mcp_x", "append", entry());
    fixture.listings["mcp_x"] = listing("mcp_x", { append: entry() });
    const d = door();
    expect(
      await d.verifyDefinition("mcp_x.append", 600, { registeredAt: 500, definitionSha256: sha }),
    ).toEqual({ ok: true });
    expect(
      await d.verifyDefinition("mcp_x.append", 600, { registeredAt: 1, definitionSha256: sha }),
    ).toMatchObject({ ok: false, detail: DEFINITION_REFUSALS.registrationChanged });
    const other = "f".repeat(64);
    expect(
      await d.verifyDefinition("mcp_x.append", 600, {
        registeredAt: 500,
        definitionSha256: other,
      }),
    ).toEqual({
      ok: false,
      code: "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
      detail: DEFINITION_REFUSALS.reapproved,
    });
    expect(getDoorApproval(fixture.db, "agent", "mcp_x", "append")?.suspendedAt).toBeNull();
  });
});

describe("a listing that never answers (agent door review, finding 1)", () => {
  test("the mesh's own deadline makes the door's check 'could not be listed': refused, no mark, no audit row, and a later listing works", async () => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-door-hang-"));
    const paths = {
      ...testProfileFolders(join(root, "config"), join(root, "data")),
      logDir: join(root, "log"),
      socketPath: join(root, "sock"),
      extensionsDir: join(root, "ext"),
      tempDir: join(root, "tmp"),
      sandboxDir: join(root, "sandbox"),
    } as PlatformPaths;
    const mesh = new LazyConnectorMesh(paths, createMockVault(), {
      listUserMcpConnectors: () => [
        {
          service_id: "mcp_x",
          command: "/bin/echo",
          args_json: "[]",
          created_at: REGISTERED_AT,
          read_paths_json: "[]",
          net_hosts_json: "[]",
          model_access: 0,
          write_paths_json: "[]",
        },
      ],
      userMcpListingDeadlineMs: 25,
    });
    const slots = (mesh as unknown as { lazySlots: Map<string, LazyMcpSlot> }).lazySlots;
    const setClient = (listTools: () => Promise<unknown>) =>
      slots.set(userMcpMeshKey("mcp_x"), {
        client: { listTools, disconnect: async () => undefined } as unknown as MCPClient,
        idleTimer: undefined,
        drain: new LazyDrainTracker(),
      });
    try {
      register("mcp_x");
      const e = entry();
      approve("mcp_x", "append", e);
      setClient(() => new Promise(() => undefined));
      const d = door({ listUserMcpDefinitions: (id) => mesh.listUserMcpToolDefinitions(id) });
      expect(await d.verifyDefinition("mcp_x.append")).toEqual({
        ok: false,
        code: "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
        detail: DEFINITION_REFUSALS.unlisted,
      });
      expect(getDoorApproval(fixture.db, "agent", "mcp_x", "append")?.suspendedAt).toBeNull();
      expect(suspendAudits()).toBe(0);
      setClient(async () => listing("mcp_x", { append: e }));
      expect(await d.verifyDefinition("mcp_x.append")).toEqual({ ok: true });
    } finally {
      await mesh.disconnect().catch(() => undefined);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
