import { describe, expect, test } from "bun:test";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { resumePendingRemovals } from "./removal.ts";
import { setupRemovalTests } from "./testing/removal.test-helpers.ts";

const scene = setupRemovalTests();
const { registerConnector } = scene;

// ---------------------------------------------------------------------------
// resumePendingRemovals — empty queue
// ---------------------------------------------------------------------------

describe("resumePendingRemovals — no pending intents", () => {
  test("returns empty array when there are no pending removals", async () => {
    const completed = await resumePendingRemovals(scene.fixture.vault, scene.fixture.localIndex);
    expect(completed).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// resumePendingRemovals — normalizedBuiltin non-null (line 151 branch=0)
// ---------------------------------------------------------------------------

describe("resumePendingRemovals — built-in connector with vault keys (line 151 branch=0)", () => {
  test("completes pending removal for a built-in connector and clears vault keys", async () => {
    registerConnector("slack");
    await scene.fixture.vault.set("slack.oauth", "tok");
    await scene.fixture.vault.set("slack.bot_token", "btok");

    // Simulate a removal that was interrupted: write the intent manually, then
    // remove the scheduler row to simulate partial completion
    const db = scene.fixture.localIndex.getDatabase();
    db.run(
      `INSERT OR REPLACE INTO connector_remove_intent (service_id, started_at) VALUES (?, ?)`,
      ["slack", Date.now()],
    );

    const completed = await resumePendingRemovals(scene.fixture.vault, scene.fixture.localIndex);
    expect(completed).toContain("slack");

    // Vault keys should have been cleared
    expect(await scene.fixture.vault.get("slack.oauth")).toBeNull();
    // remove_intent row should be gone
    const row = db
      .query<{ service_id: string }, [string]>(
        "SELECT service_id FROM connector_remove_intent WHERE service_id = ?",
      )
      .get("slack");
    expect(row).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// resumePendingRemovals — normalizedBuiltin null (line 151 branch=1)
// ---------------------------------------------------------------------------

describe("resumePendingRemovals — user-mcp connector (line 151 branch=1)", () => {
  test("completes pending removal for a user-mcp connector (normalizedBuiltin is null)", async () => {
    registerConnector("mcp_orphan");
    const db = scene.fixture.localIndex.getDatabase();
    db.run(
      `INSERT OR REPLACE INTO connector_remove_intent (service_id, started_at) VALUES (?, ?)`,
      ["mcp_orphan", Date.now()],
    );

    const completed = await resumePendingRemovals(scene.fixture.vault, scene.fixture.localIndex);
    expect(completed).toContain("mcp_orphan");

    const row = db
      .query<{ service_id: string }, [string]>(
        "SELECT service_id FROM connector_remove_intent WHERE service_id = ?",
      )
      .get("mcp_orphan");
    expect(row).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// resumePendingRemovals — error path (leaves intent intact for retry)
// ---------------------------------------------------------------------------

describe("resumePendingRemovals — error during removal leaves intent intact", () => {
  test("a failing connector is skipped and its intent remains for retry", async () => {
    // Register two connectors
    registerConnector("slack");
    registerConnector("github");

    const db = scene.fixture.localIndex.getDatabase();
    // Write intents for both
    db.run(
      `INSERT OR REPLACE INTO connector_remove_intent (service_id, started_at) VALUES (?, ?)`,
      ["slack", Date.now() - 1000],
    );
    db.run(
      `INSERT OR REPLACE INTO connector_remove_intent (service_id, started_at) VALUES (?, ?)`,
      ["github", Date.now()],
    );

    // Build a vault that throws when deleting slack keys, but succeeds for github
    const slackFailed: NimbusVault = {
      async set(key: string, value: string): Promise<void> {
        await scene.fixture.vault.set(key, value);
      },
      async get(key: string): Promise<string | null> {
        return scene.fixture.vault.get(key);
      },
      async delete(key: string): Promise<void> {
        if (key.startsWith("slack.")) {
          throw new Error("slack vault delete failed");
        }
        await scene.fixture.vault.delete(key);
      },
      async listKeys(prefix?: string): Promise<string[]> {
        return scene.fixture.vault.listKeys(prefix);
      },
    };

    const completed = await resumePendingRemovals(slackFailed, scene.fixture.localIndex);
    // github should complete; slack should be skipped
    expect(completed).toContain("github");
    expect(completed).not.toContain("slack");

    // slack intent should still be in the DB (failed → retry later)
    const slackRow = db
      .query<{ service_id: string }, [string]>(
        "SELECT service_id FROM connector_remove_intent WHERE service_id = ?",
      )
      .get("slack");
    expect(slackRow).not.toBeNull();

    // github intent should be cleared
    const githubRow = db
      .query<{ service_id: string }, [string]>(
        "SELECT service_id FROM connector_remove_intent WHERE service_id = ?",
      )
      .get("github");
    expect(githubRow).toBeNull();
  });
});
