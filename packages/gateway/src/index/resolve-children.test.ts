import { describe, expect, test } from "bun:test";

import { resolvePrSubject } from "../agents/_lib/pr-subject.ts";
import { handlePrereviewRead } from "../ipc/http-server/prereview-read.ts";
import { createSeededTokenVault } from "../ipc/test-token-vault.ts";
import {
  NOW,
  OWNER_PERSON_ID,
  prUrl,
  seedDb,
  seedGithubPr,
} from "../prreview/__fixtures__/prereview-seed.ts";
import { buildPrereviewBrief } from "../prreview/prreview-build.ts";
import { upsertIndexedItem } from "./item-store.ts";
import { RESOLVE_CANDIDATE_CAP, resolveItemByUrl } from "./resolve-by-url.ts";

/**
 * V113's latent-bug fix, through the REAL schema and writer. A review or comment URL is its pull request's URL
 * plus a fragment, and the resolve key drops the fragment, so before V113 every child shared its pull request's
 * key: more than `RESOLVE_CANDIDATE_CAP` of them made `items.resolve` answer "ambiguous" with an empty list.
 * A row with a parent is now written with no resolve key at all.
 */

const PR = prUrl("acme/app", 7);
const CHILDREN: ReadonlyArray<{ type: string; id: string; url: string }> = [
  { type: "review", id: "acme/app#7#review-1", url: `${PR}#pullrequestreview-1` },
  { type: "review_comment", id: "acme/app#7#comment-2", url: `${PR}#discussion_r2` },
  { type: "review_comment", id: "acme/app#7#comment-3", url: `${PR}#issuecomment-3` },
  { type: "review_comment", id: "acme/app#7#comment-4", url: `${PR}#note_4` },
  { type: "review_comment", id: "acme/app#7#comment-5", url: `${PR}#comment-5` },
  { type: "reviewer_state", id: "acme/app#7#reviewer-6", url: PR },
];

function seeded() {
  const db = seedDb();
  const prId = seedGithubPr(db, { number: 7, merged: false, files: ["src/a.ts"] });
  for (const c of CHILDREN) {
    upsertIndexedItem(db, {
      service: "github",
      type: c.type,
      externalId: c.id,
      title: `${c.type} on acme/app#7`,
      body: "looks fine",
      url: c.url,
      canonicalUrl: c.url,
      modifiedAt: NOW,
      metadata: { repo: "acme/app", number: 7 },
      syncedAt: NOW,
      parentItemId: prId,
    });
  }
  return { db, prId };
}

describe("a pull request with review and comment children still resolves", () => {
  test("the fixture has more children than the candidate cap", () => {
    expect(CHILDREN.length).toBeGreaterThan(RESOLVE_CANDIDATE_CAP);
  });

  test("resolveItemByUrl finds the pull request, by its own URL and by each child's", () => {
    const { db, prId } = seeded();
    for (const url of [PR, ...CHILDREN.map((c) => c.url)]) {
      const res = resolveItemByUrl(db, url);
      expect(res.found ? { id: res.item.id, type: res.item.type } : res).toEqual({
        id: prId,
        type: "pr",
      });
    }
  });

  test("buildPrereviewBrief targets the pull request", () => {
    const { db, prId } = seeded();
    const b = buildPrereviewBrief(db, PR, NOW, [OWNER_PERSON_ID]);
    expect(b.target.itemId).toBe(prId);
    expect(b.target.number).toBe(7);
  });

  test("resolvePrSubject (agents.why / agents.impact) finds the pull request", () => {
    const { db, prId } = seeded();
    const res = resolvePrSubject(db, PR);
    expect(res.ok ? res.subject.itemId : res.reason).toBe(prId);
  });

  test("POST /v1/prereview does not answer 409", async () => {
    const { db } = seeded();
    const token = "prereview-token-0123456789abcdef0123456789abcdef";
    const res = await handlePrereviewRead(
      new Request("http://127.0.0.1/v1/prereview", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ url: PR }),
      }),
      db,
      {
        nowMs: () => NOW,
        clipsVault: createSeededTokenVault(
          JSON.stringify({ pre: { token, scopes: ["prereview"] } }),
        ),
      },
    );
    expect(res.status).not.toBe(409);
    expect(res.status).toBe(200);
  });
});
