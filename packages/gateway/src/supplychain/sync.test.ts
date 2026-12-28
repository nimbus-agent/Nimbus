/**
 * The supply-chain sync over the real store, index and signature check; only the network is faked.
 * The attestations are real, recorded ones. The rest of GitHub's replies follow its documentation.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { plantForTest, unplantForTest } from "../honeytoken/testing/planted.test-helpers.ts";
import { ProviderRateLimiter } from "../sync/rate-limiter.ts";
import { RateLimitError, type SyncContext, UnauthenticatedError } from "../sync/types.ts";
import { GAPS } from "./gaps.ts";
import { eraseSupplyChainForService, readRepoStates } from "./store.ts";
import { isSupplyChainRefusal } from "./sync.ts";
import {
  BUNDLE_URL,
  change,
  type Harness,
  harness,
  NPM_PURL,
  PYPI_PURL,
  reply,
  sbomPackage,
  TAG,
  TOKEN,
  URLS,
} from "./testing/supply-chain-sync.test-helpers.ts";

let open: Harness[] = [];
const start = (...args: Parameters<typeof harness>): Harness => {
  const h = harness(...args);
  open.push(h);
  return h;
};
afterEach(() => {
  for (const h of open) h.db.close();
  open = [];
  unplantForTest();
});

const gapOf = (h: Harness, step: string): string | null | undefined =>
  readRepoStates(h.db)[0]?.steps[step as "release"]?.gap;
const evidenceOf = (h: Harness, purl: string) =>
  h.rows<{ state: string; reason: string | null; repository: string | null }>(
    `SELECT state, reason, repository, files_asked, files_total FROM package_evidence WHERE purl = '${purl}'`,
  )[0];

describe("a run where everything answers", () => {
  test("stores the changes, the packages, the signed file and the evidence", async () => {
    const h = start();
    await h.sync();
    expect(h.rows("SELECT repo, name, is_signed, state, logged, level FROM sbom_artifact")).toEqual(
      [
        {
          repo: "cli/cli",
          name: "gh.tar.gz",
          is_signed: 1,
          state: "verified",
          logged: 1,
          level: "SLSA Build L2",
        },
      ],
    );
    expect(h.rows("SELECT change, purl, scope FROM sbom_change")).toEqual([
      { change: "added", purl: NPM_PURL, scope: "runtime" },
    ]);
    expect(h.rows("SELECT ecosystem, name, version FROM sbom_component ORDER BY name")).toEqual([
      { ecosystem: "npm", name: "@sigstore/core", version: "4.0.2" },
      { ecosystem: "pypi", name: "sampleproject", version: "4.0.0" },
    ]);
    expect(evidenceOf(h, NPM_PURL)).toMatchObject({
      state: "attested",
      repository: "sigstore/sigstore-js",
    });
    // Only the source file of the two has an attestation.
    expect(evidenceOf(h, PYPI_PURL)).toMatchObject({
      state: "none",
      repository: "pypa/sampleproject",
      files_asked: 2,
      files_total: 2,
    });
    const [state] = readRepoStates(h.db);
    expect(state).toMatchObject({
      latestReleaseTag: TAG,
      changesReleaseTag: TAG,
      artifactsReleaseTag: TAG,
      sbomReportId: null,
    });
    expect(Object.values(state?.steps ?? {}).map((s) => s.gap)).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
  });

  test("the token goes to the API alone, no redirect is followed, and one row per registry is recorded first", async () => {
    const h = start();
    await h.sync();
    for (const { url, init } of h.calls) {
      const sent = new Headers(init.headers).get("authorization");
      expect(sent).toBe(url.startsWith("https://api.github.com/") ? `Bearer ${TOKEN}` : null);
      expect(init.redirect).toBe("manual");
    }
    expect(h.ledger).toEqual(["npm_registry", "pypi"]);
  });

  test("an answer that still holds is not asked for again; after 30 days it is", async () => {
    const h = start();
    await h.sync();
    h.calls.length = 0;
    await h.sync();
    expect(h.urls().filter((u) => !u.includes("github"))).toEqual([BUNDLE_URL]);
    h.options.now += 31 * 86_400_000;
    await h.sync();
    expect(h.urls()).toContain(URLS.npm);
  });
});

describe("what a step does when GitHub does not answer it", () => {
  test("each failure names its reason and leaves the other steps to run", async () => {
    const h = start();
    h.answers[URLS.compare] = reply({}, 403);
    h.answers[URLS.generate] = reply({}, 404);
    await h.sync();
    expect(gapOf(h, "changes")).toBe(GAPS.changesRefused);
    expect(gapOf(h, "packages")).toBe(GAPS.packagesRefused);
    expect(gapOf(h, "artifacts")).toBeNull();
    h.answers[URLS.compare] = reply({}, 422);
    h.answers[URLS.repo] = () => {
      throw new Error("no network");
    };
    await h.sync();
    expect(gapOf(h, "release")).toBe(GAPS.unreachable("GitHub"));
  });

  test("a new release whose files cannot be checked never shows the old release's files as its own", async () => {
    const h = start();
    await h.sync();
    h.answers[URLS.latest] = reply({
      tag_name: "v3",
      assets: [{ name: "new.tar.gz", digest: `sha256:${"a".repeat(64)}` }],
    });
    h.answers[
      `https://api.github.com/repos/cli/cli/attestations/sha256:${"a".repeat(64)}?per_page=10&predicate_type=https%3A%2F%2Fslsa.dev%2Fprovenance%2Fv1`
    ] = reply({}, 500);
    await h.sync();
    const [state] = readRepoStates(h.db);
    expect(state).toMatchObject({ latestReleaseTag: "v3", artifactsReleaseTag: TAG });
    expect(gapOf(h, "artifacts")).toBe(GAPS.status("GitHub", 500));
  });

  test("a new release with no files is checked and empty", async () => {
    const h = start();
    await h.sync();
    h.answers[URLS.latest] = reply({ tag_name: "v3", assets: [] });
    h.answers["https://api.github.com/repos/cli/cli/dependency-graph/compare/v3...trunk"] = reply(
      [],
    );
    await h.sync();
    expect(readRepoStates(h.db)[0]).toMatchObject({
      artifactsReleaseTag: "v3",
      changesReleaseTag: "v3",
    });
    expect(h.rows("SELECT * FROM sbom_artifact")).toEqual([]);
    expect(h.rows("SELECT * FROM sbom_change")).toEqual([]);
  });

  test("no published release drops what the last one left", async () => {
    const h = start();
    await h.sync();
    h.answers[URLS.latest] = reply({}, 404);
    await h.sync();
    expect(gapOf(h, "release")).toBe(GAPS.noRelease);
    expect(gapOf(h, "changes")).toBeUndefined();
    expect(h.rows("SELECT * FROM sbom_artifact")).toEqual([]);
    expect(readRepoStates(h.db)[0]?.latestReleaseTag).toBeNull();
  });

  test("a rate limit and a refused token end the run", async () => {
    const h = start();
    h.answers[URLS.repo] = reply({}, 403, { "x-ratelimit-remaining": "0" });
    await expect(h.sync()).rejects.toBeInstanceOf(RateLimitError);
    const other = start();
    other.answers[URLS.repo] = reply({}, 401);
    await expect(other.sync()).rejects.toBeInstanceOf(UnauthenticatedError);
  });

  test("a used-up quota waits for GitHub's reset, an hour at most", async () => {
    const waits = async (seconds: number, more: Record<string, string> = {}): Promise<number> => {
      const h = start();
      h.answers[URLS.repo] = reply({}, 403, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + seconds),
        ...more,
      });
      const e = await h.sync().catch((err: unknown) => err);
      if (!(e instanceof RateLimitError)) throw new Error("expected a rate limit");
      return (e.retryAfter.getTime() - Date.now()) / 1000;
    };
    expect(Math.abs((await waits(1_800)) - 1_800)).toBeLessThan(30);
    expect(Math.abs((await waits(90_000)) - 3_600)).toBeLessThan(30);
    expect(Math.abs((await waits(-5)) - 60)).toBeLessThan(30);
    expect(Math.abs((await waits(1_800, { "retry-after": "120" })) - 120)).toBeLessThan(30);
  });

  test("a token that is not for github.com is never sent", async () => {
    for (const host of ["enterprise", "unreadable"] as const) {
      const h = start();
      h.options.host = host;
      await h.sync();
      expect(h.calls).toEqual([]);
    }
  });

  test("an answer that is too large is not read to its end", async () => {
    const h = start();
    let sent = 0;
    h.answers[URLS.repo] = () =>
      new Response(
        new ReadableStream({
          pull(c) {
            sent += 1_000_000;
            c.enqueue(new Uint8Array(1_000_000));
          },
        }),
      );
    await h.sync();
    expect(gapOf(h, "release")).toBe(GAPS.tooLarge("GitHub"));
    expect(sent).toBeLessThan(12_000_000);
  });
});

describe("removing, and what is never stored", () => {
  test("a removal in mid-run writes nothing more; connected again, it runs", async () => {
    const h = start();
    let removal: Promise<void> | undefined;
    const good = h.answers[URLS.report];
    h.answers[URLS.report] = () => {
      removal = h.syncable.abortForRemoval?.();
      return good?.() ?? new Response();
    };
    await h.sync();
    await removal;
    expect(h.rows("SELECT * FROM sbom_component")).toEqual([]);
    if (good !== undefined) h.answers[URLS.report] = good;
    await h.sync();
    expect(h.rows("SELECT * FROM sbom_component")).not.toEqual([]);
  });

  test("a removal does not wait for the limiter's pause", async () => {
    const h = start();
    const asked = Promise.withResolvers<void>();
    const limiter = new ProviderRateLimiter();
    limiter.penalise("github", 600_000);
    h.ctx.rateLimiter.acquire = (...args) => {
      asked.resolve();
      return limiter.acquire(...args);
    };
    const run = h.sync();
    await asked.promise;
    await h.syncable.abortForRemoval?.();
    await run;
    expect(h.calls).toEqual([]);
  });

  test("rows erased while the token is read are not written by that run", async () => {
    const h = start();
    const read = h.ctx.getSharedSecret;
    const ctx: SyncContext = {
      ...h.ctx,
      getSharedSecret: async (family, key) => {
        const value = await read(family, key);
        eraseSupplyChainForService(h.db, "github");
        return value;
      },
    };
    await h.syncable.sync(ctx, null);
    expect(readRepoStates(h.db)).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  test("rows erased in mid-run do not come back, and the next run reads again", async () => {
    const h = start();
    const good = h.answers[URLS.report];
    h.answers[URLS.report] = () => {
      eraseSupplyChainForService(h.db, "github");
      return good?.() ?? new Response();
    };
    await h.sync();
    expect(readRepoStates(h.db)).toEqual([]);
    expect(h.rows("SELECT * FROM sbom_change")).toEqual([]);
    if (good !== undefined) h.answers[URLS.report] = good;
    await h.sync();
    expect(h.rows("SELECT * FROM sbom_component")).toHaveLength(2);
  });

  test("a repository taken out of the list leaves nothing, evidence included", async () => {
    const h = start();
    await h.sync();
    h.options.config = { ...h.options.config, repos: ["acme/api"] };
    await h.sync();
    for (const table of ["sbom_artifact", "sbom_component", "sbom_change", "package_evidence"]) {
      expect(h.rows(`SELECT * FROM ${table}`)).toEqual([]);
    }
    expect(readRepoStates(h.db).map((s) => s.repo)).toEqual(["acme/api"]);
  });

  test("the repository tried longest ago goes first", async () => {
    const h = start({ repos: ["a/one", "a/two"], registries: false });
    const order = () => [...new Set(h.urls().map((u) => /repos\/(a\/\w+)/.exec(u)?.[1]))];
    h.answers["https://api.github.com/repos/a/one"] = reply({}, 429);
    await expect(h.sync()).rejects.toBeInstanceOf(RateLimitError);
    expect(order()).toEqual(["a/one"]);
    h.calls.length = 0;
    h.answers["https://api.github.com/repos/a/one"] = reply({}, 404);
    h.options.now += 1;
    await h.sync();
    expect(order()).toEqual(["a/two", "a/one"]);
  });

  test("a planted decoy is not stored, wherever it stands (I69)", async () => {
    const h = start();
    const planted = plantForTest();
    h.answers[URLS.compare] = reply([
      change("added", NPM_PURL, { manifest: `config/${planted.github}/package.json` }),
    ]);
    h.answers[URLS.report] = reply({ packages: [sbomPackage(planted.github, NPM_PURL)] });
    await h.sync();
    const stored = JSON.stringify([
      h.rows("SELECT * FROM sbom_change"),
      h.rows("SELECT * FROM sbom_component"),
    ]);
    expect(stored).not.toContain(planted.github);
    expect(planted.sightings().map((s) => s.place)).toContain("index");
  });
});

test("a refused section and an emptied list are the sync's own reasons to pause", async () => {
  const h = start({ repos: [] });
  const reason = h.syncable.preflight?.();
  expect(isSupplyChainRefusal(reason)).toBe(true);
  expect(isSupplyChainRefusal("paused by the owner")).toBe(false);
  await expect(h.sync()).rejects.toThrow("lists no repositories");
});
