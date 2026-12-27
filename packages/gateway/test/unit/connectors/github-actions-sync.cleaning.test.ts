import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { SyncOnly } from "../../../src/db/write.ts";
import { Bench, FOREIGN, HOUR, MINUTE, T0 } from "./github-actions-sync.fake-github.ts";

let b: Bench;
beforeEach(async () => {
  b = await Bench.open();
  b.github.pulls[FOREIGN] = [{ branch: "mine", sha: "my-head" }];
});
afterEach(() => b.close());

describe("the one-time removal of other people's runs", () => {
  test("removes them, old rows without a repo too, and keeps every run that may be the owner's", async () => {
    b.store({ id: 1 });
    b.store({ id: 2, old: true });
    b.store({ id: 3, event: "dynamic", branch: "mine" });
    b.store({ id: 11, branch: "mine", old: true });
    b.store({ id: 12, sha: "my-head" });
    b.store({ id: 13, event: null });
    b.store({ id: 14, branch: null });
    b.store({ id: 15, metadata: "{broken" });
    b.store({ id: 16, url: "https://ghe.example.com/big/project/actions/runs/16" });
    b.store({ id: 17, url: null });
    const res = await b.sync();
    expect(b.stored()).toEqual([11, 12, 13, 14, 15, 16, 17]);
    expect(res.itemsDeleted).toBe(3);
  });

  test("the branch of a stored pull request keeps a run too", async () => {
    b.context().upsertItem({
      service: "github",
      type: "pr",
      externalId: `${FOREIGN}#5`,
      title: "a pull request",
      bodyPreview: "",
      url: `https://github.com/${FOREIGN}/pull/5`,
      canonicalUrl: null,
      modifiedAt: T0,
      authorId: null,
      metadata: { repo: "Big/Project", branch: "from-the-index" },
      pinned: false,
      syncedAt: T0,
    });
    b.store({ id: 1, branch: "from-the-index" });
    b.store({ id: 2 });
    await b.sync();
    expect(b.stored()).toEqual([1]);
  });

  test("what hangs on a row goes with it, and no history is written", async () => {
    b.store({ id: 1 });
    const { db } = b.fixture;
    db.run(
      `INSERT INTO embedding_chunk (item_id, chunk_index, chunk_text, model, dims, embedded_at, vec_rowid)
       VALUES (?, 0, 'x', 'm', 384, 1, 1)`,
      [`github_actions:${FOREIGN}#run-1`],
    );
    expect(b.hasGraphEntity(1)).toBe(true);
    await b.sync();
    expect(b.stored()).toEqual([]);
    expect(b.hasGraphEntity(1)).toBe(false);
    for (const sql of [
      "SELECT COUNT(*) AS n FROM embedding_chunk",
      "SELECT COUNT(*) AS n FROM item_history",
      "SELECT COUNT(*) AS n FROM item_fts WHERE item_fts MATCH 'stored'",
    ]) {
      expect(db.query<{ n: number }, []>(sql).get()?.n, sql).toBe(0);
    }
  });

  test("a repository no longer among the GitHub items is cleaned as well", async () => {
    b.github.permissions["gone/away"] = { push: false };
    b.store({ id: 1, full: "gone/away" });
    await b.sync();
    expect(b.stored("gone/away")).toEqual([]);
    expect(b.github.count("/repos/gone/away/actions")).toBe(0);
  });

  test("goes on after a restart, in more than one transaction", async () => {
    for (let i = 1; i <= 250; i++) b.store({ id: i, branch: i % 50 === 0 ? "mine" : "theirs" });
    const ctx = b.context();
    let batches = 0;
    const failing = {
      ...ctx,
      writeBatch: <T>(fn: () => SyncOnly<T>): T => {
        batches += 1;
        if (batches === 2) throw new Error("stopped here");
        return ctx.writeBatch(fn);
      },
    };
    await expect(b.sync(T0, failing)).rejects.toThrow("stopped here");
    expect(b.stored().length).toBeGreaterThan(5);
    expect(b.stored().length).toBeLessThan(250);
    b.restart();
    await b.sync(T0 + MINUTE);
    expect(b.stored()).toEqual([50, 100, 150, 200, 250]);
  });

  test("is done once, and a run stored since it began is never a candidate", async () => {
    b.store({ id: 1 });
    b.github.pullCount = 1001;
    await b.sync();
    b.store({ id: 2, syncedMs: T0 + MINUTE });
    b.github.pullCount = undefined;
    await b.sync(T0 + 2 * MINUTE);
    expect(b.stored()).toEqual([2]);
    b.store({ id: 3 });
    await b.sync(T0 + 3 * MINUTE);
    expect(b.stored()).toEqual([2, 3]);
  });

  test.each(["repo", "read:org,public_repo"])(
    "a classic token that may write (%s) needs no pull request as a second sign",
    async (scopes) => {
      b.store({ id: 1 });
      b.github.scopes = scopes;
      b.github.pulls = {};
      await b.sync();
      expect(b.stored()).toEqual([]);
    },
  );

  test("a repository without stored runs has nothing to remove, now or later", async () => {
    await b.sync();
    b.store({ id: 1 });
    await b.sync(T0 + MINUTE);
    expect(b.stored()).toEqual([1]);
  });
});

describe("nothing is removed", () => {
  test.each<[string, () => void]>([
    [
      "the answer has no permissions",
      () => {
        b.github.permissions[FOREIGN] = null;
      },
    ],
    [
      "the repository is not readable",
      () => {
        b.github.permissions = {};
      },
    ],
    [
      "the login is not known",
      () => {
        b.github.overrides.push({ match: "/user", status: 401 });
      },
    ],
    [
      "the token is limited and there is no second sign",
      () => {
        b.github.scopes = null;
        b.github.pulls = {};
      },
    ],
    ...["", "read:org, read:user", "repo:status, public_repo_x"].map(
      (scopes): [string, () => void] => [
        `a classic token may write nowhere (scopes "${scopes}") and there is no second sign`,
        () => {
          b.github.scopes = scopes;
          b.github.pulls = {};
        },
      ],
    ),
    [
      "GitHub calls the owner a member on one of their pull requests",
      () => {
        b.github.pulls[FOREIGN] = [{ branch: "mine" }, { branch: "b", association: "MEMBER" }];
      },
    ],
    [
      "there are more pull requests than GitHub lists",
      () => {
        b.github.pullCount = 1001;
      },
    ],
    [
      "the list is shorter than its count",
      () => {
        b.github.pullCount = 2;
      },
    ],
    [
      "the config names the repository in a broken value",
      () => {
        b.config(`[github]\nwatch_repos = ["${FOREIGN}"\n`);
      },
    ],
  ])("when %s", async (_what, arrange) => {
    b.store({ id: 1 });
    arrange();
    await b.sync();
    await b.sync(T0 + 2 * HOUR);
    expect(b.stored()).toEqual([1]);
  });

  test("when the list of pull requests has an error; the next run tries again", async () => {
    b.store({ id: 1 });
    b.github.pullCount = 1001;
    await b.sync();
    b.github.pullCount = undefined;
    b.github.overrides = [{ match: "/graphql", status: 200, body: { errors: [{ message: "x" }] } }];
    await b.sync(T0 + MINUTE);
    expect(b.stored()).toEqual([1]);
    b.github.overrides = [];
    await b.sync(T0 + 2 * MINUTE);
    expect(b.stored()).toEqual([]);
  });

  test("in a repository that was the owner's, also after they lost access", async () => {
    b.github.permissions[FOREIGN] = { push: true };
    b.store({ id: 1 });
    await b.sync();
    b.github.permissions[FOREIGN] = { push: false };
    await b.sync(T0 + 2 * HOUR);
    await b.sync(T0 + 3 * HOUR);
    expect(b.stored()).toEqual([1]);
  });

  test("while GitHub did not confirm within the hour that the owner cannot write", async () => {
    b.store({ id: 1 });
    b.github.pullCount = 1001;
    await b.sync();
    b.github.pullCount = undefined;
    b.github.permissions = {};
    await b.sync(T0 + 61 * MINUTE);
    expect(b.stored()).toEqual([1]);
    b.github.permissions[FOREIGN] = { push: false };
    await b.sync(T0 + 72 * MINUTE);
    expect(b.stored()).toEqual([]);
  });

  test("once the owner names the repository while the removal is under way", async () => {
    b.store({ id: 1 });
    b.github.pullCount = 1001;
    await b.sync();
    b.github.pullCount = undefined;
    b.config(`[github]\nwatch_repos = ["${FOREIGN}"]\n`);
    await b.sync(T0 + MINUTE);
    b.config("");
    await b.sync(T0 + 2 * MINUTE);
    expect(b.stored()).toEqual([1]);
  });

  test("while the config cannot be read, also when the removal had begun", async () => {
    b.store({ id: 1 });
    b.github.pullCount = 1001;
    await b.sync();
    b.github.pullCount = undefined;
    await b.sync(T0 + MINUTE, { ...b.context(), githubNamedRepos: () => null });
    expect(b.stored()).toEqual([1]);
    await b.sync(T0 + 2 * MINUTE);
    expect(b.stored()).toEqual([]);
  });

  test("on another instance, even one with the same names and an unreadable config", async () => {
    b.store({ id: 1, url: `https://ghe.example.com/${FOREIGN}/actions/runs/1` });
    b.github.pullCount = 1001;
    await b.sync();
    b.github.pullCount = undefined;
    await b.fixture.vault.set("github.api_base", "https://ghe.example.com");
    b.github.overrides = [{ match: "ghe.example.com", status: 403 }];
    await b.sync(T0 + MINUTE, { ...b.context(), githubNamedRepos: () => null }).catch(() => null);
    await b.sync(T0 + 2 * MINUTE).catch(() => null);
    expect(b.stored()).toEqual([1]);
  });

  test("a new token is asked about again until GitHub says whose it is", async () => {
    await b.sync();
    await b.fixture.vault.set("github.pat", "another-stub-pat");
    b.github.overrides = [{ match: "/user", status: 500 }];
    await b.sync(T0 + MINUTE);
    await b.sync(T0 + 2 * MINUTE);
    expect(b.github.count("/user")).toBe(3);
    b.github.overrides = [];
    await b.sync(T0 + 3 * MINUTE);
    await b.sync(T0 + 4 * MINUTE);
    expect(b.github.count("/user")).toBe(4);
  });

  test("with another person's token, from its first run on", async () => {
    b.store({ id: 1 });
    b.github.pullCount = 1001;
    await b.sync();
    b.github.pullCount = undefined;
    b.github.login = "other";
    b.github.permissions[FOREIGN] = { push: true };
    await b.fixture.vault.set("github.pat", "another-stub-pat");
    await b.sync(T0 + MINUTE);
    await b.sync(T0 + 2 * MINUTE);
    expect(b.stored()).toEqual([1]);
  });
});
