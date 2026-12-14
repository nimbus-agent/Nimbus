/**
 * Generates the golden agent-brief fixture consumed by nimbus-client's
 * conformance gate. The payloads come from the real dispatchAgentsRpc →
 * emitBriefWithSynthesis path, so the fixture cannot drift from the wire by
 * being written down wrong.
 *
 * Every agent runs against a fresh in-memory index. Most need nothing in it: an
 * empty index still yields a brief, with its gaps saying why. The few that refuse
 * on an empty index (`oncall` with no incident, `standup` with no identity,
 * `premortem` with no epic) get the minimum seed in SEEDS, all of it synthetic.
 * No runner is passed, so synthesis is never attempted and nothing reaches a
 * model or the network.
 *
 * Usage: bun run scripts/gen-agent-brief-fixtures.ts > agent-briefs.json
 */
import type { Database as DatabaseType } from "bun:sqlite";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { upsertIndexedItem } from "../packages/gateway/src/index/item-store.ts";
import { LocalIndex } from "../packages/gateway/src/index/local-index.ts";
import { dispatchAgentsRpc } from "../packages/gateway/src/ipc/agents-rpc.ts";
import { insertPerson } from "../packages/gateway/src/people/person-store.ts";
import { ensureFullSqlite } from "../packages/gateway/src/platform/sqlite-runtime.ts";

const HOUR_MS = 60 * 60 * 1000;

/** The one synthetic person `standup` (as the owner) and `negotiate` (as the subject) are about. */
const SELF_PERSON_ID = "person-acme-dev";
const ONCALL_INCIDENT_EXTERNAL_ID = "INC-ACME-1";
const PREMORTEM_EPIC_KEY = "PAY-100";

const PARAMS: Record<string, Record<string, unknown>> = {
  expert: { topicOrFile: "src/payments/charge.ts" },
  impact: { fileOrPrUrl: "src/payments/charge.ts" },
  catchup: { sinceMs: 259_200_000 },
  ghost: { file: "src/payments/charge.ts" },
  conflicts: { file: "src/payments/charge.ts" },
  huddle: { sinceMs: 259_200_000 },
  janitor: { resourceRef: "repo:acme/payments#branch/wip" },
  preflight: { ref: "HEAD", namespace: "payments" },
  why: { ref: "src/payments/charge.ts:42" },
  ownership: { path: "src/payments/charge.ts" },
  decisions: {},
  glossary: {},
  changelog: { sinceMs: 259_200_000 },
  // `upsertIndexedItem` keys an item `<service>:<externalId>`; `incidentId` is that item id.
  premortem: { epicRef: PREMORTEM_EPIC_KEY },
  oncall: { incidentId: `pagerduty:${ONCALL_INCIDENT_EXTERNAL_ID}` },
  standup: {},
  negotiate: { personId: SELF_PERSON_ID },
  excellence: {},
};

function seedSelfPerson(db: DatabaseType): void {
  insertPerson(db, {
    id: SELF_PERSON_ID,
    displayName: "Acme Dev",
    canonicalEmail: "dev@acme.example",
    githubLogin: "acme-dev",
    gitlabLogin: null,
    slackHandle: null,
    linearMemberId: null,
    jiraAccountId: null,
    notionUserId: null,
    linked: false,
    metadata: {},
  });
}

/**
 * The minimum each agent needs to emit `briefReady` rather than refuse. An agent
 * absent here runs against the empty index.
 */
const SEEDS: Partial<Record<string, (db: DatabaseType) => void>> = {
  // `--incident <id>` briefs the named row whatever its status, so one PagerDuty
  // incident item is enough; the explicit id needs no identity or service config.
  oncall: (db) => {
    const now = Date.now();
    upsertIndexedItem(db, {
      service: "pagerduty",
      type: "incident",
      externalId: ONCALL_INCIDENT_EXTERNAL_ID,
      title: "acme payments: elevated charge failures",
      modifiedAt: now,
      syncedAt: now,
      metadata: {
        status: "triggered",
        severity: "P1",
        urgency: "high",
        opened_at_ms: now - 2 * HOUR_MS,
        pagerduty_service_id: "PACMEPAY",
        assignee_emails: ["dev@acme.example"],
      },
    });
  },
  // A childless Jira epic: enough to resolve the ref, not enough to build a cohort.
  premortem: (db) => {
    const now = Date.now();
    upsertIndexedItem(db, {
      service: "jira",
      type: "issue",
      externalId: PREMORTEM_EPIC_KEY,
      title: "Acme payments: move charges to the v2 ledger",
      metadata: { issue_type: "Epic", status_category: "in_progress" },
      modifiedAt: now,
      syncedAt: now,
    });
  },
  // The owner comes from `[user] me_person_id` (CONFIG_TOML below), so no
  // `git config` lookup decides who this is; the row makes that id a real person.
  standup: seedSelfPerson,
  negotiate: seedSelfPerson,
};

/**
 * `nimbus.toml` for the agents that read owner config. Only `standup` does: its
 * handler takes the owner's identity from `[user]`, and without it would fall
 * back to this machine's own git config.
 */
const CONFIG_TOML: Partial<Record<string, string>> = {
  standup: `[user]\nme_person_id = "${SELF_PERSON_ID}"\n`,
};

/**
 * Drive every agent through the real dispatch path and collect its `briefReady`
 * payload. Exported so the shape-snapshot test can call this directly rather than
 * shelling out and parsing stdout.
 */
export async function generateAgentBriefFixtures(): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};

  for (const [agent, params] of Object.entries(PARAMS)) {
    // Same schema bootstrap the agents-rpc tests use (`freshDb()` in agents-rpc.test.ts).
    ensureFullSqlite();
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    let configDir: string | undefined;

    try {
      SEEDS[agent]?.(db);
      const toml = CONFIG_TOML[agent];
      if (toml !== undefined) {
        configDir = mkdtempSync(join(tmpdir(), "nimbus-brief-fixture-"));
        writeFileSync(join(configDir, "nimbus.toml"), toml, "utf8");
      }

      out[agent] = await new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${agent} never emitted`)), 20_000);
        const settle = (fn: () => void): void => {
          clearTimeout(timer);
          fn();
        };
        // The dispatch promise must be caught, not discarded: a synchronous
        // validation failure (a bad PARAMS entry) rejects here without ever
        // calling notify, and a discarded rejection would stall for the full
        // 20s timeout and then report the misleading "never emitted".
        dispatchAgentsRpc(`agents.${agent}`, params, {
          db,
          ...(configDir === undefined ? {} : { configDir }),
          notify: (method: string, p: unknown) => {
            if (method === `${agent}.briefReady`) settle(() => resolve(p));
            if (method === `${agent}.briefError`) {
              settle(() => reject(new Error(`${agent} errored: ${JSON.stringify(p)}`)));
            }
          },
        }).catch((err: unknown) => {
          settle(() => reject(err instanceof Error ? err : new Error(String(err))));
        });
      });
    } finally {
      // finally, so a rejection above cannot leak this agent's database handle or temp dir.
      db.close();
      if (configDir !== undefined) rmSync(configDir, { recursive: true, force: true });
    }
  }

  return out;
}

// CLI entry: bun run scripts/gen-agent-brief-fixtures.ts > agent-briefs.json
if (import.meta.main) {
  process.stdout.write(`${JSON.stringify(await generateAgentBriefFixtures(), null, 2)}\n`);
}
