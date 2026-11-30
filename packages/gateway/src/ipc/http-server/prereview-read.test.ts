import { describe, expect, test } from "bun:test";

import { upsertIndexedItem } from "../../index/item-store.ts";
import { NOW, prUrl, seedDb, seedGithubPr } from "../../prreview/__fixtures__/prereview-seed.ts";
import { WRITE_ROUTE_ALLOWLIST } from "../http-write-routes.ts";
import { createSeededTokenVault } from "../test-token-vault.ts";
import type { ReadOnlyHttpServerOptions } from "./options.ts";
import { handlePrereviewRead } from "./prereview-read.ts";

const PREREVIEW = "prereview-token-0123456789abcdef0123456789abcdef";
const DATA = "data-token-0123456789abcdef0123456789abcdef0123";
const AGENTS = "agents-token-0123456789abcdef0123456789abcdef01";
const OLD = "legacy-token-0123456789abcdef0123456789abcdef01";

const OPTS: ReadOnlyHttpServerOptions = {
  nowMs: () => NOW,
  clipsVault: createSeededTokenVault(
    JSON.stringify({
      pre: { token: PREREVIEW, scopes: ["prereview"] },
      data: { token: DATA, scopes: ["data"] },
      agents: { token: AGENTS, scopes: ["clip", "briefs", "agents"] },
      legacy: OLD,
    }),
  ),
};

function post(body: string, token = PREREVIEW): Request {
  return new Request("http://127.0.0.1/v1/prereview", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body,
  });
}

function seeded() {
  const db = seedDb();
  for (let i = 1; i <= 5; i++) {
    seedGithubPr(db, { number: i, files: ["src/index/schema.ts", "docs/architecture.md"] });
  }
  seedGithubPr(db, { number: 100, merged: false, files: ["src/index/schema.ts"] });
  return db;
}

describe("POST /v1/prereview", () => {
  test("serves a brief to a prereview-scoped token", async () => {
    const url = prUrl("acme/app", 100);
    const res = await handlePrereviewRead(post(JSON.stringify({ url })), seeded(), OPTS);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { markdown: string; brief: unknown };
    expect(body.markdown.length).toBeGreaterThan(0);
    expect(JSON.stringify(body.brief)).toContain(url);
  });

  test("refuses a token without the prereview scope", async () => {
    for (const token of [DATA, AGENTS]) {
      const res = await handlePrereviewRead(
        post(JSON.stringify({ url: prUrl("acme/app", 100) }), token),
        seeded(),
        OPTS,
      );
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe("insufficient_scope");
    }
  });

  test("a legacy bare-string token does not gain prereview", async () => {
    const res = await handlePrereviewRead(
      post(JSON.stringify({ url: prUrl("acme/app", 100) }), OLD),
      seeded(),
      OPTS,
    );
    expect(res.status).toBe(403);
  });

  test("maps each miss reason to its status", async () => {
    const db = seeded();
    upsertIndexedItem(db, {
      service: "github",
      type: "issue",
      externalId: "acme/app#7",
      title: "An issue",
      url: "https://github.com/acme/app/issues/7",
      modifiedAt: NOW,
      syncedAt: NOW,
    });
    const cases: [string, number, string][] = [
      [prUrl("acme/app", 999), 404, "not_indexed"],
      ["https://github.com/acme/app/issues/7", 422, "not_a_pr"],
      ["ftp://example.com/x", 400, "unresolvable_url"],
    ];
    for (const [url, status, reason] of cases) {
      const res = await handlePrereviewRead(post(JSON.stringify({ url })), db, OPTS);
      expect(res.status).toBe(status);
      expect(((await res.json()) as { reason: string }).reason).toBe(reason);
    }
  });

  test("an ambiguous URL is 409", async () => {
    const db = seeded();
    const url = prUrl("acme/app", 100);
    upsertIndexedItem(db, {
      service: "gitlab",
      type: "pr",
      externalId: "mirror!100",
      title: "A mirror of the same PR",
      url,
      modifiedAt: NOW,
      syncedAt: NOW,
    });
    const res = await handlePrereviewRead(post(JSON.stringify({ url })), db, OPTS);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { reason: string }).reason).toBe("ambiguous");
  });

  test("rejects a non-object body", async () => {
    const arr = await handlePrereviewRead(post("[]"), seeded(), OPTS);
    expect(arr.status).toBe(400);
    expect(((await arr.json()) as { error: string }).error).toBe("invalid_request");
    const bad = await handlePrereviewRead(post("not json"), seeded(), OPTS);
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe("invalid_json");
  });

  test("GET is 405", async () => {
    const res = await handlePrereviewRead(
      new Request("http://127.0.0.1/v1/prereview", {
        headers: { authorization: `Bearer ${PREREVIEW}` },
      }),
      seeded(),
      OPTS,
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  test("an unexpected failure is a JSON 500, never Bun's error page", async () => {
    const db = seeded();
    db.close();
    const res = await handlePrereviewRead(
      post(JSON.stringify({ url: prUrl("acme/app", 100) })),
      db,
      OPTS,
    );
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toBe("prereview_failed");
  });

  test("is not on the write allowlist", () => {
    expect(WRITE_ROUTE_ALLOWLIST.some((r) => r.endsWith(" /v1/prereview"))).toBe(false);
  });
});
