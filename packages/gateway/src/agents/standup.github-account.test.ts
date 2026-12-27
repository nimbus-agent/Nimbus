import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import { GITHUB_CURSOR_PREFIX } from "../connectors/_lib/github/ids.ts";
import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { encodeNimbusJsonCursor } from "../connectors/nimbus-json-cursor.ts";
import { setSchedulerCursor, upsertSchedulerRegistration } from "../sync/scheduler-store.ts";
import type { StandupBrief } from "./_lib/standup-types.ts";
import { emitStandupBrief } from "./standup.ts";

const TRACKER = "person-tracker";
const GITHUB = "person-github";
const DAY = 86_400_000;

function person(
  db: Database,
  id: string,
  name: string,
  email: string | null,
  login: string | null,
) {
  db.run(
    "INSERT INTO person (id, display_name, canonical_email, github_login) VALUES (?, ?, ?, ?)",
    [id, name, email, login],
  );
}

function item(db: Database, id: string, type: string, author: string, meta: unknown): void {
  const at = Date.now() - 3_600_000;
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, url, modified_at, author_id, metadata, synced_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
    [id, type === "issue" ? "jira" : "github", type, id, id, at, author, JSON.stringify(meta), at],
  );
}

const open: Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

/** The owner as two indexed people: the ticket tracker's, with the git e-mail, and the GitHub account. */
function splitOwner(): Database {
  const db = createMemoryIndexDb();
  open.push(db);
  const at = Date.now() - 3_600_000;
  person(db, TRACKER, "Ada Lovelace", "ada@example.com", null);
  person(db, GITHUB, "ada-codes", null, "ada-codes");
  person(db, "person-other", "Bob", null, "bob");
  upsertSchedulerRegistration(db, "github", 60_000, at, false);
  setSchedulerCursor(
    db,
    "github",
    encodeNimbusJsonCursor(GITHUB_CURSOR_PREFIX, { login: "ada-codes" }),
  );
  item(db, "ENG-1", "issue", TRACKER, { created_at_ms: at });
  item(db, "pr-open", "pr", GITHUB, { state: "open" });
  item(db, "pr-merged", "pr", GITHUB, { state: "merged", merged: true, merged_at: at });
  item(db, "pr-of-bob", "pr", "person-other", { state: "open" });
  return db;
}

async function standup(
  db: Database,
  opts: { override?: string; email?: string } = {},
): Promise<{ text: string; brief: StandupBrief }> {
  const seen: Array<{ method: string; params: unknown }> = [];
  await emitStandupBrief({
    db,
    sessionId: "s",
    lookbackMs: DAY,
    ...(opts.override === undefined ? {} : { mePersonIdOverride: opts.override }),
    runGit: () => Promise.resolve(opts.email ?? "ada@example.com"),
    notify: (method, params) => seen.push({ method, params }),
  });
  // The brief is built without being awaited by the caller, so it lands on a later tick.
  for (let i = 0; i < 50 && seen.length === 0; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
  const ready = seen.find((s) => s.method === "standup.briefReady");
  if (ready === undefined) throw new Error(`no standup.briefReady among ${JSON.stringify(seen)}`);
  const { brief, findings } = ready.params as { brief: string; findings: StandupBrief };
  return { text: brief, brief: findings };
}

const ids = (rows: ReadonlyArray<{ id: string }>): string[] => rows.map((r) => r.id);

describe("standup: the owner is one person in the tracker and another on GitHub", () => {
  test("the signed-in GitHub account's work counts too, and the brief says so", async () => {
    const { text, brief } = await standup(splitOwner());
    expect(ids(brief.ticketsOpened)).toEqual(["ENG-1"]);
    expect(ids(brief.prsActive)).toEqual(["pr-open"]);
    expect(ids(brief.prsMerged)).toEqual(["pr-merged"]);
    expect(brief.identity.personId).toBe(TRACKER);
    expect(brief.identity.githubAccount).toEqual({
      personId: GITHUB,
      displayName: "ada-codes",
      counted: true,
    });
    expect(text).toContain("_and: `ada-codes` (the account GitHub is connected with)_");
    expect(text).toContain(`nimbus people link ${TRACKER} ${GITHUB}`);
  });

  test("a pinned person is used alone, and the brief names the account it leaves out", async () => {
    const { text, brief } = await standup(splitOwner(), { override: TRACKER });
    expect(ids(brief.ticketsOpened)).toEqual(["ENG-1"]);
    expect(brief.prsActive).toEqual([]);
    expect(brief.identity.githubAccount?.counted).toBe(false);
    expect(text).not.toContain("_and: ");
    expect(text).toContain("`ada-codes`, the account GitHub is connected with, is not counted");
  });

  test("a pinned id that is not in the index: the GitHub account's id is offered, not a link that fails", async () => {
    const { text } = await standup(splitOwner(), { override: "person-gone" });
    expect(text).toContain(`to \`${GITHUB}\`, or remove it`);
    expect(text).not.toContain("nimbus people link person-");
  });

  test("a pinned id cannot break out of its place in the text", async () => {
    const db = splitOwner();
    const id = "a`\n## Forged";
    person(db, id, "Ada", null, null);
    const { text } = await standup(db, { override: id });
    expect(text).not.toContain("\n## Forged");
    expect(text).toContain(`\`nimbus people link a## Forged ${GITHUB}\``);
  });

  test("nor can a pinned id that is not in the index", async () => {
    const { text } = await standup(splitOwner(), { override: "a`\n## Forged" });
    expect(text).not.toContain("\n## Forged");
    expect(text).toContain("carries the id `a## Forged`");
  });

  test("one person for both: nothing is counted twice and no second account is named", async () => {
    const db = splitOwner();
    db.run("UPDATE person SET canonical_email = NULL WHERE id = ?", [TRACKER]);
    db.run("UPDATE person SET canonical_email = 'ada@example.com' WHERE id = ?", [GITHUB]);
    const { text, brief } = await standup(db);
    expect(ids(brief.prsActive)).toEqual(["pr-open"]);
    expect(brief.identity.githubAccount).toBeUndefined();
    expect(text).not.toContain("_and: ");
    expect(text).not.toContain("nimbus people link person-");
  });

  test("a GitHub name cannot break out of its place in the text", async () => {
    const db = splitOwner();
    db.run("UPDATE person SET display_name = ? WHERE id = ?", ["a`\n## Forged", GITHUB]);
    const { text } = await standup(db);
    expect(text).not.toContain("\n## Forged");
    expect(text).toContain("_and: `a## Forged` (");
  });
});
