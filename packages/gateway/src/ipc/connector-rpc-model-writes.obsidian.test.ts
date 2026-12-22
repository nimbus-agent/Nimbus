import { describe, expect, test } from "bun:test";
import {
  getModelWriteEnablement,
  isObsidianWriteGrantApproved,
  setModelWriteEnablement,
} from "../connectors/connector-writes/enablement-store.ts";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import { isModelOfferableRow } from "../connectors/connector-writes/model-offerable.ts";
import { row, withPreview } from "../connectors/connector-writes/types.ts";
import type { LazyConnectorMesh } from "../connectors/lazy-mesh/mesh.ts";
import type { ToolExecutor } from "../engine/executor.ts";
import { createMockVault } from "../vault/mock.ts";
import { dispatchConnectorRpc } from "./connector-rpc.ts";
import {
  handleConnectorWritesDisable,
  handleConnectorWritesEnable,
  type ModelWritesDeps,
} from "./connector-rpc-handlers/model-writes.ts";
import {
  OPEN,
  refusal,
  setupConnectorRpcModelWritesTests,
} from "./testing/connector-rpc-model-writes.test-helpers.ts";

const fixture = setupConnectorRpcModelWritesTests();
const { executor } = fixture;

describe("the Obsidian opt-in restarts the Obsidian connector (B4b, I15)", () => {
  function obsidianDeps(
    exec: ToolExecutor | undefined,
    seen: Array<boolean | undefined>,
  ): ModelWritesDeps {
    return {
      db: fixture.db,
      toolExecutor: exec,
      getEnforcedPolicy: () => OPEN,
      now: () => 9,
      // Records whether the opt-in row existed at the moment of the restart.
      onObsidianGrantChanged: () => {
        seen.push(getModelWriteEnablement(fixture.db, "obsidian") !== undefined);
        return Promise.resolve();
      },
    };
  }

  test("an approved enable obsidian restarts once, AFTER the row is written", async () => {
    const seen: Array<boolean | undefined> = [];
    await handleConnectorWritesEnable(
      { service: "obsidian", wave: 2 },
      obsidianDeps(executor(true), seen),
    );
    expect(seen).toEqual([true]);
  });

  test("a declined enable restarts nothing", async () => {
    const seen: Array<boolean | undefined> = [];
    await refusal(
      handleConnectorWritesEnable({ service: "obsidian" }, obsidianDeps(executor(false), seen)),
    );
    expect(seen).toEqual([]);
  });

  test("disable obsidian restarts after the row is gone, even when there was none", async () => {
    const seen: Array<boolean | undefined> = [];
    setModelWriteEnablement(fixture.db, "obsidian", 2, 1, ["obsidian_append_to_daily_note"]);
    expect(
      await handleConnectorWritesDisable({ service: "obsidian" }, obsidianDeps(undefined, seen)),
    ).toEqual({ removed: true });
    expect(
      await handleConnectorWritesDisable({ service: "obsidian" }, obsidianDeps(undefined, seen)),
    ).toEqual({ removed: false });
    expect(seen).toEqual([false, false]);
  });

  test("enabling or disabling another service restarts nothing", async () => {
    const seen: Array<boolean | undefined> = [];
    await handleConnectorWritesEnable({ service: "github" }, obsidianDeps(executor(true), seen));
    await handleConnectorWritesDisable({ service: "github" }, obsidianDeps(undefined, seen));
    expect(seen).toEqual([]);
  });

  test("dispatchConnectorRpc wires the restart to the mesh's restartObsidian", async () => {
    let restarts = 0;
    const connectorMesh = {
      iacPathDepsForEnable: () => undefined,
      restartObsidian: () => {
        restarts += 1;
        return Promise.resolve();
      },
    } as unknown as LazyConnectorMesh;
    const run = (method: string, exec?: ToolExecutor) =>
      dispatchConnectorRpc({
        method,
        params: { service: "obsidian" },
        vault: createMockVault(),
        localIndex: fixture.localIndex,
        openUrl: async () => {},
        syncScheduler: undefined,
        connectorMesh,
        getEnforcedPolicy: () => OPEN,
        ...(exec === undefined ? {} : { toolExecutor: exec }),
      });
    await run("connector.writesEnable", executor(true));
    await run("connector.writesDisable");
    expect(restarts).toBe(2);
  });

  test("isObsidianWriteGrantApproved: only an obsidian opt-in that approved the append", () => {
    expect(isObsidianWriteGrantApproved(fixture.db)).toBe(false);
    setModelWriteEnablement(fixture.db, "obsidian", 2, 1, []);
    expect(isObsidianWriteGrantApproved(fixture.db)).toBe(false);
    setModelWriteEnablement(fixture.db, "github", 2, 1, ["obsidian_append_to_daily_note"]);
    expect(isObsidianWriteGrantApproved(fixture.db)).toBe(false);
    setModelWriteEnablement(fixture.db, "obsidian", 2, 1, ["obsidian_append_to_daily_note"]);
    expect(isObsidianWriteGrantApproved(fixture.db)).toBe(true);
  });
});

describe("the Obsidian enable prompt names the folders it may write (B4b Task B3)", () => {
  // The real append row has no template until B4b Task B4, so a synthetic offerable one stands in.
  const T = { target: "{vault_id}", summary: "s", fields: [] };
  const APPEND = withPreview(
    row("obsidian_append_to_daily_note", "obsidian.note.append", "write", 2),
    T,
  );
  const SCOPE = { roots: ["/n"], notes: ["/n/v/YYYY-MM-DD.md"], skipped: [] };

  function deps(exec: ToolExecutor, over: Partial<ModelWritesDeps> = {}): ModelWritesDeps {
    return {
      db: fixture.db,
      toolExecutor: exec,
      getEnforcedPolicy: () => OPEN,
      now: () => 3,
      rows: [APPEND],
      obsidianWriteScope: () => SCOPE,
      ...over,
    };
  }

  test("the prompt shows the roots and the vaults when the append is offerable", async () => {
    const prompts: string[] = [];
    await handleConnectorWritesEnable(
      { service: "obsidian", wave: 2 },
      deps(executor(true, prompts)),
    );
    const p = prompts[0] ?? "";
    expect(p).toContain("sandbox WRITE ONE FILE per vault: today's daily note");
    expect(p).toContain("Daily notes it may write (one file a day):\n  /n/v/YYYY-MM-DD.md");
    expect(p).toContain("Nothing else in a vault becomes writable");
    expect(isObsidianWriteGrantApproved(fixture.db)).toBe(true);
  });

  test("a scope that throws: the prompt still names the widening, folders unknown", async () => {
    const prompts: string[] = [];
    await handleConnectorWritesEnable(
      { service: "obsidian", wave: 2 },
      deps(executor(true, prompts), {
        obsidianWriteScope: () => {
          throw new Error("EACCES");
        },
      }),
    );
    expect(prompts[0]).toContain("(the files are not known to this gateway process)");
  });

  test("no scope is read when the append is not offerable", async () => {
    let reads = 0;
    const prompts: string[] = [];
    await handleConnectorWritesEnable(
      { service: "obsidian", wave: 2 },
      deps(executor(true, prompts), {
        rows: [row("obsidian_append_to_daily_note", "obsidian.note.append", "write", 2)],
        obsidianWriteScope: () => {
          reads += 1;
          return SCOPE;
        },
      }),
    );
    expect(reads).toBe(0);
    expect(prompts[0]).not.toContain("sandbox WRITE");
    expect(isObsidianWriteGrantApproved(fixture.db)).toBe(false);
  });

  test("dispatchConnectorRpc reads the scope from the mesh", async () => {
    let reads = 0;
    const connectorMesh = {
      iacPathDepsForEnable: () => undefined,
      restartObsidian: () => Promise.resolve(),
      obsidianWriteScope: () => {
        reads += 1;
        return SCOPE;
      },
    } as unknown as LazyConnectorMesh;
    const r = await dispatchConnectorRpc({
      method: "connector.writesEnable",
      params: { service: "obsidian", wave: 2 },
      vault: createMockVault(),
      localIndex: fixture.localIndex,
      openUrl: async () => {},
      syncScheduler: undefined,
      connectorMesh,
      getEnforcedPolicy: () => OPEN,
      toolExecutor: executor(true),
    });
    expect(r.kind).toBe("hit");
    // The real append row is not offerable yet (its template lands in Task B4): no scope read.
    expect(reads).toBe(
      isModelOfferableRow(
        CONNECTOR_WRITE_ROWS.find((x) => x.toolId === "obsidian_append_to_daily_note") ?? APPEND,
      )
        ? 1
        : 0,
    );
  });
});
