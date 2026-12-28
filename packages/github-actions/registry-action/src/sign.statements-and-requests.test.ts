import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  currentPublisherKeys,
  publicKeyFromSeed,
  publisherKeyFingerprint,
  signIndex,
  trustStatementId,
  verifyRegistryIndexPinned,
  verifyTrustStatement,
} from "../../../registry-format/src/index.ts";
import { runSign } from "./sign.ts";
import {
  b64,
  git,
  makeExtension,
  makeRevocation,
  makeRotation,
  OTHER_SEED,
  originHead,
  originIndex,
  PUBLISHER_SEED,
  pushMaintainer,
  ROOT_KEY_INPUT,
  ROOT_PUBLIC_KEY,
  ROOT_SEED,
  syncMaintainer,
  write,
  writePublish,
  writeRequest,
  writeStatement,
} from "./testing/registry-repo.ts";
import { setupSignTests } from "./testing/sign.test-helpers.ts";

// Each test copies real repositories and spawns git dozens of times.
setDefaultTimeout(60_000);

const fixture = setupSignTests();
const { deps, sign, mergePublish } = fixture;

describe("publisher statements", () => {
  const OTHER_KEY = b64(publicKeyFromSeed(OTHER_SEED));
  const STRANGER_SEED = new Uint8Array(32).fill(13);

  async function mergeStatement(s: unknown, name?: string): Promise<string> {
    syncMaintainer(fixture.repo, "main");
    const rel = writeStatement(fixture.repo.maintainer, s, name);
    pushMaintainer(fixture.repo, "main", "merge statement");
    return rel;
  }

  test("a rotation and the first version under the new key land in ONE merge", async () => {
    await mergePublish();
    await sign();
    syncMaintainer(fixture.repo, "main");
    const rotation = await makeRotation(PUBLISHER_SEED, OTHER_SEED);
    writeStatement(fixture.repo.maintainer, rotation);
    writePublish(
      fixture.repo.maintainer,
      await makeExtension(fixture.scratch, { version: "1.1.0", seed: OTHER_SEED }),
    );
    pushMaintainer(fixture.repo, "main", "merge rotation + publish");
    await sign();

    const index = originIndex(fixture.repo);
    await verifyRegistryIndexPinned(index, ROOT_PUBLIC_KEY);
    expect(index.sequence).toBe(3);
    expect(index.statements).toEqual([rotation]);
    expect(index.extensions["acme/echo"]?.publisher.key).toBe(OTHER_KEY);
    // What a client reads from this index: the publisher's one current key is the new one.
    expect([...currentPublisherKeys(index, "acme")]).toEqual([OTHER_KEY]);
    expect(Object.keys(index.extensions["acme/echo"]?.versions ?? {}).sort()).toEqual([
      "1.0.0",
      "1.1.0",
    ]);
    expect(fixture.warnings).toEqual([]);
    expect(git(fixture.repo.origin, "log", "-1", "--format=%s", "gh-pages")).toContain(
      trustStatementId(rotation).slice(0, 12),
    );
  });

  test("a revocation-only merge re-signs at sequence + 1 so it reaches clients", async () => {
    await mergePublish();
    await sign();
    const revocation = await makeRevocation(PUBLISHER_SEED);
    await mergeStatement(revocation);
    await sign();
    const index = originIndex(fixture.repo);
    expect(index.sequence).toBe(3);
    expect(index.statements).toEqual([revocation]);
  });

  test("deleting a statement file later never removes it from the signed index", async () => {
    await mergePublish();
    await sign();
    const revocation = await makeRevocation(PUBLISHER_SEED);
    const rel = await mergeStatement(revocation);
    await sign();
    syncMaintainer(fixture.repo, "main");
    rmSync(join(fixture.repo.maintainer, ...rel.split("/")));
    writePublish(
      fixture.repo.maintainer,
      await makeExtension(fixture.scratch, {
        id: "beta/other",
        seed: OTHER_SEED,
        publisherId: "beta",
      }),
    );
    pushMaintainer(fixture.repo, "main", "delete statement");
    await sign();
    expect(originIndex(fixture.repo).statements).toEqual([revocation]);
  });

  test("a stranger's statement is skipped with a warning; nothing else changes, nothing is signed", async () => {
    await mergePublish();
    await sign();
    const head = originHead(fixture.repo, "gh-pages");
    const rel = await mergeStatement(await makeRotation(STRANGER_SEED, OTHER_SEED));
    await sign();
    expect(originHead(fixture.repo, "gh-pages")).toBe(head);
    expect(fixture.warnings).toHaveLength(1);
    expect(fixture.warnings[0]).toContain(`skipped ${rel}`);
    expect(fixture.warnings[0]).toContain("not bound to publisher acme");
  });

  test("a statement file not named by its statement id is skipped", async () => {
    await mergePublish();
    await sign();
    await mergeStatement(await makeRevocation(PUBLISHER_SEED), "a".repeat(64));
    await sign();
    expect(originIndex(fixture.repo).statements).toBeUndefined();
    expect(fixture.warnings[0]).toContain("is not named by its statement id");
  });
});

describe("maintainer requests and the report URL (trust layer PR 4a)", () => {
  const PUBLISHER_FP = publisherKeyFingerprint(b64(publicKeyFromSeed(PUBLISHER_SEED)));
  const revoke = {
    kind: "key.revoke",
    publisherId: "acme",
    keyFingerprint: PUBLISHER_FP,
    reason: "leaked",
  };

  async function mergeRequest(name: string, request: unknown): Promise<string> {
    syncMaintainer(fixture.repo, "main");
    const rel = writeRequest(fixture.repo.maintainer, name, request);
    pushMaintainer(fixture.repo, "main", "merge request");
    return rel;
  }

  test("a merged revocation request is signed by the root once — re-runs and renamed copies add nothing", async () => {
    await mergePublish();
    await sign();
    await mergeRequest("revoke-acme", revoke);
    await sign();
    const index = originIndex(fixture.repo);
    expect(index.sequence).toBe(3);
    const statements = (index.statements as Array<Record<string, unknown>>) ?? [];
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatchObject({
      kind: "key.revoke",
      keyFingerprint: PUBLISHER_FP,
      signerKey: ROOT_PUBLIC_KEY,
    });
    expect(verifyTrustStatement(statements[0] as never, { registryRootKey: ROOT_PUBLIC_KEY })).toBe(
      "registry",
    );
    const head = originHead(fixture.repo, "gh-pages");
    await sign();
    await mergeRequest("revoke-acme-again", { ...revoke, reason: "still leaked" });
    await sign();
    expect(originHead(fixture.repo, "gh-pages")).toBe(head);
  });

  test("deleting the request file later never removes the signed block", async () => {
    await mergePublish();
    await sign();
    const rel = await mergeRequest("revoke-acme", revoke);
    await sign();
    syncMaintainer(fixture.repo, "main");
    rmSync(join(fixture.repo.maintainer, ...rel.split("/")));
    writePublish(
      fixture.repo.maintainer,
      await makeExtension(fixture.scratch, { version: "1.1.0" }),
    );
    pushMaintainer(fixture.repo, "main", "delete request");
    await sign();
    expect((originIndex(fixture.repo).statements as unknown[]) ?? []).toHaveLength(1);
  });

  test("a takedown of an extension published in the same merge is signed with its publisher", async () => {
    syncMaintainer(fixture.repo, "main");
    writePublish(fixture.repo.maintainer, await makeExtension(fixture.scratch));
    writeRequest(fixture.repo.maintainer, "takedown-echo", {
      kind: "extension.takedown",
      extensionId: "acme/echo",
      versions: "*",
      reason: "malware",
    });
    pushMaintainer(fixture.repo, "main", "publish + takedown");
    await sign();
    const [s] = (originIndex(fixture.repo).statements as Array<Record<string, unknown>>) ?? [];
    expect(s).toMatchObject({
      kind: "extension.takedown",
      extensionId: "acme/echo",
      publisherId: "acme",
    });
  });

  test("an invalid request warns and signs nothing", async () => {
    await mergePublish();
    await sign();
    const head = originHead(fixture.repo, "gh-pages");
    const rel = await mergeRequest("bad", { kind: "key.revoke", publisherId: "acme" });
    await sign();
    expect(originHead(fixture.repo, "gh-pages")).toBe(head);
    expect(fixture.warnings.join("\n")).toContain(rel);
  });

  test("the report URL is set from the repository once and never overwritten", async () => {
    await mergePublish();
    await runSign(
      { workspace: fixture.repo.workspace, rootKey: ROOT_KEY_INPUT, repository: "acme/registry" },
      deps(),
    );
    expect(originIndex(fixture.repo).reportUrl).toBe("https://github.com/acme/registry/issues/new");
    await mergePublish({ version: "1.1.0" });
    await runSign(
      { workspace: fixture.repo.workspace, rootKey: ROOT_KEY_INPUT, repository: "other/repo" },
      deps(),
    );
    expect(originIndex(fixture.repo).reportUrl).toBe("https://github.com/acme/registry/issues/new");
  });

  test("keeps the index's livenessKey across a sign run", async () => {
    syncMaintainer(fixture.repo, "gh-pages");
    const { signature: _omit, ...unsigned } = originIndex(fixture.repo);
    const livenessKey = b64(publicKeyFromSeed(OTHER_SEED));
    const withKey = await signIndex({ ...unsigned, livenessKey }, ROOT_SEED);
    write(fixture.repo.maintainer, "index.json", `${JSON.stringify(withKey, null, 2)}\n`);
    pushMaintainer(fixture.repo, "gh-pages", "name a liveness key");
    await mergePublish();
    await sign();
    const index = originIndex(fixture.repo);
    expect(index.livenessKey).toBe(livenessKey);
    expect(Object.keys(index.extensions)).toEqual(["acme/echo"]);
    await expect(verifyRegistryIndexPinned(index, ROOT_PUBLIC_KEY)).resolves.toBeUndefined();
  });
});
