import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { PrereviewBrief } from "../agents/_lib/prreview-types.ts";
import { encodeNimbusJsonCursor } from "../connectors/nimbus-json-cursor.ts";
import { handlePrereviewRead } from "../ipc/http-server/prereview-read.ts";
import { dispatchPrereviewRpc, type PrereviewResult } from "../ipc/prreview-rpc.ts";
import { createSeededTokenVault } from "../ipc/test-token-vault.ts";
import { insertPerson } from "../people/person-store.ts";
import { setSchedulerCursor, upsertSchedulerRegistration } from "../sync/scheduler-store.ts";
import {
  NOW,
  OWNER_PERSON_ID,
  prUrl,
  seedDb,
  seedGithubPr,
  seedReview,
} from "./__fixtures__/prereview-seed.ts";
import { buildPrereviewBrief } from "./prreview-build.ts";
import { resolvePrereviewOwner } from "./prreview-owner.ts";

/**
 * Slice 3 indexes reviews OTHER people left on the owner's pull requests as `review` rows too. The pre-review
 * brief quotes the owner's own past reviews only, so it filters on the owner's person id and fails closed when
 * that id cannot be resolved.
 */

const TARGET = 100;
const URL = prUrl("acme/app", TARGET);

function repo() {
  const db = seedDb();
  for (let i = 1; i <= 4; i++) {
    seedGithubPr(db, { number: i, title: `Past ${String(i)}`, files: ["src/a/x.ts", "docs/a.md"] });
  }
  seedGithubPr(db, { number: TARGET, merged: false, files: ["src/a/x.ts"] });
  seedReview(db, { prNumber: 1, reviewId: 1, state: "COMMENTED", body: "owner note" });
  seedReview(db, {
    prNumber: 2,
    reviewId: 2,
    state: "CHANGES_REQUESTED",
    body: "a reviewer's note on my pull request",
    authorId: "person:someone-else",
  });
  seedReview(db, {
    prNumber: 3,
    reviewId: 3,
    state: "COMMENTED",
    body: "an unattributed note",
    authorId: null,
  });
  return db;
}

const bodies = (b: PrereviewBrief): string[] => (b.reviewNotes ?? []).map((n) => n.body);

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function configDir(toml: string): string {
  const d = mkdtempSync(join(tmpdir(), "nimbus-prreview-owner-"));
  dirs.push(d);
  writeFileSync(join(d, "nimbus.toml"), toml);
  return d;
}

async function viaRpc(owner: readonly string[]): Promise<PrereviewBrief> {
  const out = await dispatchPrereviewRpc(
    "prreview.run",
    { url: URL },
    { db: repo(), now: () => NOW, resolveOwner: async () => owner },
    { kind: "cli" },
  );
  if (out.kind !== "hit") throw new Error("miss");
  return (out.value as PrereviewResult).brief;
}

/** `prreview.run` with the production resolver, as `ops-rpcs.ts` wires it. */
async function viaRpcResolved(db: Database, dir: string): Promise<PrereviewBrief> {
  const out = await dispatchPrereviewRpc(
    "prreview.run",
    { url: URL },
    { db, now: () => NOW, resolveOwner: () => resolvePrereviewOwner(db, dir) },
    { kind: "cli" },
  );
  if (out.kind !== "hit") throw new Error("miss");
  return (out.value as PrereviewResult).brief;
}

const GH_PERSON = "person:gh-login";

/**
 * The GitHub connector authenticated as `login` (its cursor's `login`, as `github-sync.ts` writes it), and
 * the person the review rows' GitHub login resolves to; that person's own review on PR 4.
 */
function githubConnectedAs(db: Database, login: string): Database {
  upsertSchedulerRegistration(db, "github", 60_000, NOW, false);
  setSchedulerCursor(db, "github", encodeNimbusJsonCursor("nimbus-ghub1:", { etag: null, login }));
  insertPerson(db, {
    id: GH_PERSON,
    displayName: "octo-owner",
    canonicalEmail: null,
    githubLogin: "octo-owner",
    gitlabLogin: null,
    slackHandle: null,
    linearMemberId: null,
    jiraAccountId: null,
    notionUserId: null,
    linked: false,
    metadata: {},
  });
  seedReview(db, {
    prNumber: 4,
    reviewId: 4,
    state: "COMMENTED",
    body: "my review, by GitHub login",
    authorId: GH_PERSON,
  });
  return db;
}

async function viaHttp(dir: string, db: Database = repo()): Promise<PrereviewBrief> {
  const token = "prereview-token-0123456789abcdef0123456789abcdef";
  const res = await handlePrereviewRead(
    new Request("http://127.0.0.1/v1/prereview", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ url: URL }),
    }),
    db,
    {
      configDir: dir,
      nowMs: () => NOW,
      clipsVault: createSeededTokenVault(JSON.stringify({ pre: { token, scopes: ["prereview"] } })),
    },
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { brief: PrereviewBrief }).brief;
}

describe("the pre-review brief quotes only the owner's reviews", () => {
  test("prreview notes quote only the owner's reviews", () => {
    const b = buildPrereviewBrief(repo(), URL, NOW, [OWNER_PERSON_ID]);
    expect(bodies(b)).toEqual(["owner note"]);
    expect(b.counts.reviewsMatched).toBe(1);
  });

  test("prreview notes are empty when the owner's person id is unresolved", () => {
    const b = buildPrereviewBrief(repo(), URL, NOW, []);
    expect(bodies(b)).toEqual([]);
    expect(b.counts.reviewsMatched).toBe(0);
    expect(b.reviewTerms).toEqual([]);
  });

  test("prreview.run quotes only the owner's reviews", async () => {
    expect(bodies(await viaRpc([OWNER_PERSON_ID]))).toEqual(["owner note"]);
  });

  test("prreview.run quotes nothing when the owner's person id is unresolved", async () => {
    expect(bodies(await viaRpc([]))).toEqual([]);
  });

  test("POST /v1/prereview quotes only the owner's reviews", async () => {
    const dir = configDir(`[user]\nme_person_id = "${OWNER_PERSON_ID}"\n`);
    expect(bodies(await viaHttp(dir))).toEqual(["owner note"]);
  });

  test("POST /v1/prereview quotes nothing when the owner's person id is unresolved", async () => {
    // No `[user]` override, and no person in the index matches the git e-mail or the OS user name.
    const dir = configDir("");
    expect(bodies(await viaHttp(dir))).toEqual([]);
  });

  // No `[user]` override and no person matching the git e-mail or OS user: the GitHub login is the only link.
  test("prreview.run: an owner resolved only by GitHub login gets their reviews and nobody else's", async () => {
    const db = githubConnectedAs(repo(), "octo-owner");
    expect(bodies(await viaRpcResolved(db, configDir("")))).toEqual(["my review, by GitHub login"]);
  });

  test("POST /v1/prereview: an owner resolved only by GitHub login gets their reviews and nobody else's", async () => {
    const db = githubConnectedAs(repo(), "octo-owner");
    expect(bodies(await viaHttp(configDir(""), db))).toEqual(["my review, by GitHub login"]);
  });

  test("both identities resolved: the self person's and the GitHub login person's reviews", async () => {
    const db = githubConnectedAs(repo(), "octo-owner");
    const dir = configDir(`[user]
me_person_id = "${OWNER_PERSON_ID}"
`);
    const want = ["my review, by GitHub login", "owner note"];
    expect(bodies(await viaRpcResolved(db, dir)).sort()).toEqual(want);
    expect(bodies(await viaHttp(dir, db)).sort()).toEqual(want);
  });

  test("neither resolves (no override, a connector login no person carries): no notes on either path", async () => {
    const db = githubConnectedAs(repo(), "someone-unknown");
    expect(bodies(await viaRpcResolved(db, configDir("")))).toEqual([]);
    expect(bodies(await viaHttp(configDir(""), db))).toEqual([]);
  });
});
