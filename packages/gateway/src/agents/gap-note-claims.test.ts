/**
 * A `## Gaps` note states a fact about the index to the person who ran the brief. Each of these
 * once said more than the check behind it had found: "no connector records who started a
 * deployment" (Vercel does), and "Nothing to configure" for package dependencies that one setting
 * turns on.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { LocalIndex } from "../index/local-index.ts";
import { runImpact } from "./impact.ts";
import { buildStandupBrief } from "./standup.ts";

describe("a gap note claims only what its check found", () => {
  test("standup: the deployment note is about the missing link to a person, not about every connector", () => {
    const db = createMemoryIndexDb();
    try {
      const brief = buildStandupBrief({
        db,
        nowMs: 1_800_000_000_000,
        lookbackMs: 86_400_000,
        identity: {
          personId: "person-me",
          source: "git",
          displayName: "Ada Lovelace",
          personRowExists: true,
        },
        startedAtMs: performance.now(),
      });
      const note = brief.gaps.find((g) => g.detail.includes("Deployments you triggered"));
      expect(note?.detail).toContain("nothing in the index links a person to a deployment");
      // Vercel's mapper stores the creator's username (`vercel-deployment-mapping.ts`).
      expect(note?.detail).toContain("Vercel keeps the username");
      expect(note?.detail).not.toContain("no connector records who");
      expect(note?.remediation).not.toContain("the connectors do not give this");
    } finally {
      db.close();
    }
  });

  test("impact: with nothing depending on the start, the note names the setting that records package dependencies", async () => {
    const db = new Database(":memory:");
    try {
      LocalIndex.ensureSchema(db);
      db.run(
        "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
          "('graph:symbol:s', 'symbol', 'item:filesystem:src/s.ts', 'src/s.ts', 'filesystem', '{}')",
      );
      const brief = await runImpact(
        { fileOrPrUrl: "src/s.ts" },
        { db, sessionId: "t-gap-claims", notify: () => {} },
      );
      const note = brief.gaps.find(
        (g) => g.detail === "Nothing in the index is recorded as depending on this.",
      );
      expect(note).toBeDefined();
      // `filesystem-v2-sync.ts` reads package dependencies only where `dependency_graph` is on.
      expect(note?.remediation).toContain("dependency_graph");
      expect(note?.remediation).not.toContain("Nothing to configure");
    } finally {
      db.close();
    }
  });
});
