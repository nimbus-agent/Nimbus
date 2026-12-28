/**
 * `check` over real git: a bare origin with `main` and a signed `gh-pages`, a workspace clone with
 * the pull request checked out at `HEAD`. Nothing leaves the temp directory.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { signIndex } from "../../../registry-format/src/index.ts";
import { runCheck } from "./check.ts";
import { runSign } from "./sign.ts";
import { setupCheckTests } from "./testing/check.test-helpers.ts";
import {
  git,
  makeExtension,
  makeRevocation,
  makeRotation,
  OTHER_SEED,
  PUBLISHER_SEED,
  pushMaintainer,
  ROOT_KEY_INPUT,
  write,
  writePublish,
  writeRequest,
  writeStatement,
} from "./testing/registry-repo.ts";

// Each test copies real repositories and spawns git dozens of times.
setDefaultTimeout(60_000);

const fixture = setupCheckTests();
const { deps, openPr } = fixture;

/** Run the real sign mode, so the merged publishes on `main` become signed index entries. */
function signMain(): Promise<void> {
  return runSign(
    { workspace: fixture.repo.workspace, rootKey: ROOT_KEY_INPUT },
    { ...deps(), sign: signIndex },
  );
}

const run = (): Promise<void> =>
  runCheck({ workspace: fixture.repo.workspace, baseRef: "main" }, deps());

describe("runCheck", () => {
  test("accepts a good publish and writes the reviewer summary", async () => {
    const ext = await makeExtension(fixture.scratch, {
      network: ["api.example.com", "x.example.org:8443"],
    });
    openPr((ws) => writePublish(ws, ext));
    await run();
    expect(fixture.validated).toBe(1);
    expect(fixture.summaries).toHaveLength(1);
    const md = fixture.summaries[0] ?? "";
    expect(md).toContain("**NEW ID**");
    expect(md).toContain("`acme/echo@1.0.0`");
    expect(md).toContain("- **Channel:** `stable`");
    expect(md).toMatch(/key fingerprint `[0-9a-f]{32}`/);
    expect(md).toContain("- Network hosts: `api.example.com`, `x.example.org:8443`");
    expect(md).toContain("- Filesystem read: none");
    expect(md).toContain("No runtime check of the package is performed");
    expect(fixture.logs.join("\n")).toContain("check passed: acme/echo@1.0.0 (stable) — NEW ID");
  });

  test.each([
    ["a changed index.json", (ws: string) => write(ws, "index.json", "{}")],
    ["a workflow edit", (ws: string) => write(ws, ".github/workflows/registry-check.yml", "x")],
    [
      "a config edit",
      (ws: string) =>
        write(ws, "nimbus-registry.json", '{"format":1,"requirePublisherNamespace":false}'),
    ],
    ["a README edit", (ws: string) => write(ws, "README.md", "changed")],
  ])("rejects %s alongside a publish", async (_what, edit) => {
    const ext = await makeExtension(fixture.scratch);
    openPr((ws) => {
      writePublish(ws, ext);
      edit(ws);
    });
    await expect(run()).rejects.toThrow(
      /may only add manifest\.json, package\.tgz and publish-request\.json/,
    );
    expect(fixture.validated).toBe(0);
  });

  test("rejects a change to another extension's files", async () => {
    const other = await makeExtension(fixture.scratch, { id: "acme/other" });
    writePublish(fixture.repo.maintainer, other);
    pushMaintainer(fixture.repo, "main", "merge acme/other");
    const ext = await makeExtension(fixture.scratch);
    openPr((ws) => {
      writePublish(ws, ext);
      write(ws, "extensions/acme/other/1.0.0/publish-request.json", "{}");
    });
    await expect(run()).rejects.toThrow(
      /M extensions\/acme\/other\/1\.0\.0\/publish-request\.json/,
    );
    expect(fixture.validated).toBe(0);
  });

  test("rejects a second version directory", async () => {
    const a = await makeExtension(fixture.scratch);
    const b = await makeExtension(fixture.scratch, { version: "1.1.0" });
    openPr((ws) => {
      writePublish(ws, a);
      writePublish(ws, b);
    });
    await expect(run()).rejects.toThrow(/adds exactly one extensions\/<id>\/<version>\//);
    expect(fixture.validated).toBe(0);
  });

  test("rejects a deletion alongside a publish", async () => {
    const ext = await makeExtension(fixture.scratch);
    openPr((ws) => {
      writePublish(ws, ext);
      rmSync(join(ws, "README.md"));
    });
    await expect(run()).rejects.toThrow(/it also changes: D README\.md/);
    expect(fixture.validated).toBe(0);
  });

  test("rejects a git mv of a signed file into the new dir (seen as D + A, never a rename)", async () => {
    writePublish(fixture.repo.maintainer, await makeExtension(fixture.scratch));
    pushMaintainer(fixture.repo, "main", "merge acme/echo@1.0.0");
    await signMain();
    fixture.validated = 0;
    const next = await makeExtension(fixture.scratch, { version: "1.1.0" });
    openPr((ws) => {
      write(ws, "extensions/acme/echo/1.1.0/manifest.json", next.manifest);
      write(ws, "extensions/acme/echo/1.1.0/publish-request.json", next.request);
      const from = "extensions/acme/echo/1.0.0/package.tgz";
      git(ws, "mv", from, "extensions/acme/echo/1.1.0/package.tgz");
    });
    await expect(run()).rejects.toThrow(/D extensions\/acme\/echo\/1\.0\.0\/package\.tgz/);
    expect(fixture.validated).toBe(0);
  });

  test("rejects a mode change to an added file", async () => {
    const ext = await makeExtension(fixture.scratch);
    openPr(
      (ws) => writePublish(ws, ext),
      (ws) => git(ws, "update-index", "--chmod=+x", "extensions/acme/echo/1.0.0/package.tgz"),
    );
    await expect(run()).rejects.toThrow(/package\.tgz: git mode 100755 is not a regular file/);
    expect(fixture.validated).toBe(0);
  });

  test("rejects a .gitattributes edit alongside a publish", async () => {
    const ext = await makeExtension(fixture.scratch);
    openPr((ws) => {
      writePublish(ws, ext);
      write(ws, ".gitattributes", "*.tgz -text\n");
    });
    await expect(run()).rejects.toThrow(/it also changes: A \.gitattributes/);
    expect(fixture.validated).toBe(0);
  });

  test("rejects a publish missing one of its three files", async () => {
    const ext = await makeExtension(fixture.scratch);
    openPr((ws) => {
      write(ws, "extensions/acme/echo/1.0.0/manifest.json", ext.manifest);
      write(ws, "extensions/acme/echo/1.0.0/package.tgz", ext.pkg);
    });
    await expect(run()).rejects.toThrow(/must add all of manifest\.json/);
  });

  test("rejects a pull request that changes nothing", async () => {
    openPr(() => {});
    await expect(run()).rejects.toThrow("the pull request changes no files");
  });

  test("the shared validator refuses a bad signature", async () => {
    const ext = await makeExtension(fixture.scratch, { badSignature: true });
    openPr((ws) => writePublish(ws, ext));
    await expect(run()).rejects.toThrow(/ERR_REGISTRY_SIGNATURE_INVALID/);
    expect(fixture.summaries).toEqual([]);
  });

  test("the namespace rule comes from the stricter of gh-pages and the base branch", async () => {
    const ext = await makeExtension(fixture.scratch, { id: "other/echo" });
    openPr((ws) => writePublish(ws, ext));
    await expect(run()).rejects.toThrow(/ERR_REGISTRY_NAMESPACE_REQUIRED/);
  });

  test("an id already in the signed index is not flagged NEW ID", async () => {
    const ext = await makeExtension(fixture.scratch);
    writePublish(fixture.repo.maintainer, ext);
    pushMaintainer(fixture.repo, "main", "merge");
    await signMain();
    const next = await makeExtension(fixture.scratch, { version: "1.1.0" });
    openPr((ws) => writePublish(ws, next));
    fixture.summaries = [];
    await run();
    expect(fixture.summaries[0]).not.toContain("NEW ID");
  });

  test("verifies the gh-pages index against its own root key before validating", async () => {
    git(fixture.repo.maintainer, "checkout", "-q", "gh-pages");
    const idx = JSON.parse(git(fixture.repo.maintainer, "show", "HEAD:index.json")) as Record<
      string,
      unknown
    >;
    idx["sequence"] = 7; // signature no longer covers the bytes
    write(fixture.repo.maintainer, "index.json", JSON.stringify(idx));
    pushMaintainer(fixture.repo, "gh-pages", "tamper");
    const ext = await makeExtension(fixture.scratch);
    openPr((ws) => writePublish(ws, ext));
    await expect(run()).rejects.toThrow(/ERR_REGISTRY_SIGNATURE_INVALID: index signature/);
    expect(fixture.validated).toBe(0);
  });

  test("a publisher key conflict is refused", async () => {
    const ext = await makeExtension(fixture.scratch);
    writePublish(fixture.repo.maintainer, ext);
    pushMaintainer(fixture.repo, "main", "merge");
    await signMain();
    const changedKey = await makeExtension(fixture.scratch, { version: "2.0.0", seed: OTHER_SEED });
    openPr((ws) => writePublish(ws, changedKey));
    await expect(run()).rejects.toThrow(/ERR_REGISTRY_PUBLISHER_KEY_CONFLICT/);
  });

  test("refuses without a base branch", async () => {
    await expect(
      runCheck({ workspace: fixture.repo.workspace, baseRef: "" }, deps()),
    ).rejects.toThrow(/GITHUB_BASE_REF\) is empty/);
  });
});

describe("publisher statements in a pull request", () => {
  async function signedEcho(): Promise<void> {
    writePublish(fixture.repo.maintainer, await makeExtension(fixture.scratch));
    pushMaintainer(fixture.repo, "main", "merge");
    await signMain();
  }

  test("a rotation plus the first version under the new key passes in one pull request", async () => {
    await signedEcho();
    const rotation = await makeRotation(PUBLISHER_SEED, OTHER_SEED);
    const next = await makeExtension(fixture.scratch, { version: "1.1.0", seed: OTHER_SEED });
    openPr((ws) => {
      writeStatement(ws, rotation);
      writePublish(ws, next);
    });
    fixture.summaries = [];
    await run();
    const md = fixture.summaries[0] ?? "";
    expect(md).toContain("`acme/echo@1.1.0`");
    expect(md).toContain("key.rotate");
    expect(fixture.logs.join("\n")).toContain("check passed: acme/echo@1.1.0");
  });

  test("the same publish without its rotation is refused with the --statement hint", async () => {
    await signedEcho();
    const next = await makeExtension(fixture.scratch, { version: "1.1.0", seed: OTHER_SEED });
    openPr((ws) => writePublish(ws, next));
    await expect(run()).rejects.toThrow(/--statement/);
  });

  test("a statement-only pull request (a revocation) passes without validating a package", async () => {
    await signedEcho();
    const revocation = await makeRevocation(PUBLISHER_SEED);
    openPr((ws) => writeStatement(ws, revocation));
    fixture.summaries = [];
    fixture.validated = 0;
    await run();
    expect(fixture.validated).toBe(0);
    expect(fixture.summaries[0]).toContain("key.revoke");
    expect(fixture.logs.join("\n")).toContain("check passed: 1 statement");
  });

  test("a statement the registry would skip fails the check loudly", async () => {
    await signedEcho();
    const stranger = await makeRotation(new Uint8Array(32).fill(13), OTHER_SEED);
    openPr((ws) => writeStatement(ws, stranger));
    await expect(run()).rejects.toThrow(/not bound to publisher acme/);
  });

  test("a statement file not named by its statement id is refused", async () => {
    await signedEcho();
    const revocation = await makeRevocation(PUBLISHER_SEED);
    openPr((ws) => writeStatement(ws, revocation, "b".repeat(64)));
    await expect(run()).rejects.toThrow(/is not named by its statement id/);
  });

  test("a rotation merged on the base branch but not signed yet counts, as it will for sign", async () => {
    await signedEcho();
    writeStatement(fixture.repo.maintainer, await makeRotation(PUBLISHER_SEED, OTHER_SEED));
    pushMaintainer(fixture.repo, "main", "merge rotation, not signed yet");
    const next = await makeExtension(fixture.scratch, { version: "1.1.0", seed: OTHER_SEED });
    openPr((ws) => writePublish(ws, next));
    await run();
    expect(fixture.logs.join("\n")).toContain("check passed: acme/echo@1.1.0");
  });

  test("a rotation that forks one merged on the base branch fails, as sign would refuse it", async () => {
    await signedEcho();
    writeStatement(fixture.repo.maintainer, await makeRotation(PUBLISHER_SEED, OTHER_SEED));
    pushMaintainer(fixture.repo, "main", "merge rotation, not signed yet");
    const fork = await makeRotation(PUBLISHER_SEED, new Uint8Array(32).fill(17));
    openPr((ws) => writeStatement(ws, fork));
    await expect(run()).rejects.toThrow(/fork/);
  });

  test("any other file under statements/ is still refused by the path rule", async () => {
    await signedEcho();
    openPr((ws) => write(ws, "statements/notes.txt", "hi"));
    await expect(run()).rejects.toThrow(/statements\/notes\.txt/);
  });
});

describe("check summary", () => {
  test("renders publisher strings as code spans, never as Markdown", async () => {
    const ext = await makeExtension(fixture.scratch, { name: "**bold** <img src=x> `tick`" });
    openPr((ws) => writePublish(ws, ext));
    await run();
    expect(fixture.summaries[0]).toContain("- **Name:** `` **bold** <img src=x> `tick` ``");
  });
});

describe("maintainer requests in a pull request (trust layer PR 4a)", () => {
  const takedown = {
    kind: "extension.takedown",
    extensionId: "acme/echo",
    // Not indexed in this fresh registry, so the takedown names its publisher.
    publisherId: "acme",
    versions: "*",
    reason: "malware",
  };

  test("a request-only pull request passes with a loud maintainer banner", async () => {
    openPr((ws) => writeRequest(ws, "takedown-echo", takedown));
    fixture.summaries = [];
    fixture.validated = 0;
    await run();
    expect(fixture.validated).toBe(0);
    expect(fixture.summaries[0]).toContain("MAINTAINER REQUEST");
    expect(fixture.summaries[0]).toContain("acme/echo");
  });

  test("the reviewer is told which key a revocation blocks, and why", async () => {
    const keyFingerprint = "ab".repeat(16);
    openPr((ws) =>
      writeRequest(ws, "revoke-acme", {
        kind: "key.revoke",
        publisherId: "acme",
        keyFingerprint,
        reason: "key leaked",
      }),
    );
    await run();
    expect(fixture.summaries[0]).toContain(
      `revoke publisher \`acme\`'s key \`${keyFingerprint}\` — \`key leaked\``,
    );
  });

  test("a takedown of named versions lists those versions, not every one", async () => {
    openPr((ws) => writeRequest(ws, "takedown-two", { ...takedown, versions: ["1.0.0", "1.0.1"] }));
    await run();
    expect(fixture.summaries[0]).toContain(
      "take down `acme/echo` (publisher `acme`), `1.0.0`, `1.0.1` — `malware`",
    );
    expect(fixture.summaries[0]).not.toContain("every version");
  });

  test("an invalid request fails the check", async () => {
    openPr((ws) => writeRequest(ws, "bad", { kind: "key.revoke" }));
    await expect(run()).rejects.toThrow(/trust-requests\/bad\.json/);
  });

  test("a request the sign job could never sign fails the check (it could not be removed later)", async () => {
    openPr((ws) =>
      writeRequest(ws, "takedown-gone", {
        kind: "extension.takedown",
        extensionId: "gone/tool",
        versions: "*",
        reason: "malware",
      }),
    );
    await expect(run()).rejects.toThrow(/--publisher/);
  });

  test("a request mixed with an extension directory fails the check", async () => {
    const ext = await makeExtension(fixture.scratch);
    openPr((ws) => {
      writeRequest(ws, "takedown-echo", takedown);
      writePublish(ws, ext);
    });
    await expect(run()).rejects.toThrow(/maintainer request/i);
  });
});
