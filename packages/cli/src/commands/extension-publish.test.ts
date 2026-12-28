/**
 * `nimbus extension publish` against REAL git: a local bare repo stands in for the GitHub registry
 * repository (the remote URL is an injected dep, so nothing reaches github.com), with `main` and a
 * `gh-pages` branch holding an index signed by `registry maintain`. `gh` is faked through the
 * injected `runTool`; every `git` call goes to the real binary.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { signTrustStatement, trustStatementId } from "@nimbus-dev/registry-format";
import { encodeBase64, generateEd25519Keypair } from "../lib/extension-signing.ts";
import { runTool, TOOL_NOT_STARTED } from "../lib/run-git.ts";
import { normaliseRemoteUrl, runExtensionPublish } from "./extension-publish.ts";
import {
  BRANCH,
  git,
  gitText,
  REPO,
  setupExtensionPublishTests,
  wroteToGit,
} from "./testing/extension-publish.test-helpers.ts";

const fixture = setupExtensionPublishTests();
const { makeExtension, makeRegistry, tools, deps } = fixture;

describe("nimbus extension publish", () => {
  test("opens a PR through gh: only the three files on the branch, never index.json", async () => {
    const remote = await makeRegistry();
    const ext = await makeExtension("ext");
    const t = tools("authed");
    const code = await runExtensionPublish([ext, "--registry-repo", REPO], deps(t.run, remote));
    expect(fixture.err.join("")).toBe("");
    expect(code).toBe(0);

    const changed = gitText(t.fork, "show", "--name-only", "--format=", BRANCH).split("\n");
    expect(changed.sort()).toEqual([
      "extensions/acme/tool/1.0.0/manifest.json",
      "extensions/acme/tool/1.0.0/package.tgz",
      "extensions/acme/tool/1.0.0/publish-request.json",
    ]);
    const tree = gitText(t.fork, "ls-tree", "-r", "--name-only", BRANCH).split("\n");
    expect(tree).not.toContain("index.json");
    expect(tree).not.toContain("extensions/.gitattributes");
    const manifest = git(t.fork, "show", `${BRANCH}:extensions/acme/tool/1.0.0/manifest.json`);
    expect(manifest.equals(readFileSync(join(ext, "nimbus.extension.json")))).toBe(true);
    const request = JSON.parse(
      gitText(t.fork, "show", `${BRANCH}:extensions/acme/tool/1.0.0/publish-request.json`),
    ) as Record<string, unknown>;
    expect(Object.keys(request).sort()).toEqual([
      "channel",
      "id",
      "publisherFingerprint",
      "version",
    ]);
    expect(request["channel"]).toBe("stable");

    const ghCalls = t.calls.filter((c) => c.cmd === "gh").map((c) => c.args);
    expect(ghCalls[0]).toEqual(["auth", "status"]);
    // No repository argument: gh forks the clone's own (verified) origin, from inside the clone.
    expect(ghCalls[1]).toEqual(["repo", "fork", "--remote", "--remote-name", "fork"]);
    const forkCall = t.calls.find((c) => c.cmd === "gh" && c.args[1] === "fork");
    expect(forkCall?.cwd).toContain("nimbus-publish-clone-");
    const pr = ghCalls[2] ?? [];
    expect(pr.slice(0, 10)).toEqual([
      "pr",
      "create",
      "--repo",
      REPO,
      "--base",
      "main",
      "--head",
      `alice:${BRANCH}`,
      "--title",
      "Publish acme/tool@1.0.0",
    ]);
    expect(pr[10]).toBe("--body");
    expect(pr[11]).toContain("acme/tool@1.0.0");
    expect(ghCalls).toHaveLength(3);
    expect(fixture.out.join("")).toContain(`https://github.com/${REPO}/pull/7`);
    // The temp clone is gone once the PR exists.
    expect(readdirSync(fixture.scratch)).toEqual([]);
  });

  test("--channel beta is what publish-request.json records", async () => {
    const remote = await makeRegistry();
    const ext = await makeExtension("ext");
    const t = tools("authed");
    const code = await runExtensionPublish(
      [ext, "--registry-repo", REPO, "--channel", "beta"],
      deps(t.run, remote),
    );
    expect(code).toBe(0);
    const request = JSON.parse(
      gitText(t.fork, "show", `${BRANCH}:extensions/acme/tool/1.0.0/publish-request.json`),
    ) as Record<string, unknown>;
    expect(request["channel"]).toBe("beta");
  });

  test("publish with autocrlf=true in the clone commits byte-identical manifest bytes and only the three files", async () => {
    const remote = await makeRegistry();
    const ext = await makeExtension("ext", { crlf: true });
    const clone = join(fixture.tmp, "my-clone");
    git(fixture.tmp, "clone", remote, clone);
    git(clone, "config", "core.autocrlf", "true");
    const t = tools("authed");
    const code = await runExtensionPublish(
      [ext, "--registry-repo", REPO, "--clone", clone, "--no-pr"],
      deps(t.run, remote),
    );
    expect(fixture.err.join("")).toBe("");
    expect(code).toBe(0);
    const committed = git(clone, "show", `${BRANCH}:extensions/acme/tool/1.0.0/manifest.json`);
    const source = readFileSync(join(ext, "nimbus.extension.json"));
    expect(source.includes("\r\n")).toBe(true);
    expect(committed.equals(source)).toBe(true);
    const changed = gitText(clone, "show", "--name-only", "--format=", BRANCH).split("\n");
    expect(changed).toHaveLength(3);
    // --no-pr never asks gh anything, and the user's clone is kept.
    expect(t.calls.some((c) => c.cmd === "gh")).toBe(false);
    expect(existsSync(clone)).toBe(true);
  });

  test("no gh on PATH prints push and pr commands", async () => {
    const remote = await makeRegistry();
    const ext = await makeExtension("ext");
    const t = tools("absent");
    const code = await runExtensionPublish([ext, "--registry-repo", REPO], deps(t.run, remote));
    expect(code).toBe(0);
    const text = fixture.out.join("");
    expect(text).toContain(`git push fork ${BRANCH}`);
    expect(text).toContain("  gh repo fork --remote --remote-name fork\n");
    expect(text).toContain(
      `gh pr create --repo ${REPO} --base main --head <your-github-user>:${BRANCH} --title "Publish acme/tool@1.0.0"`,
    );
    // The printed clone keeps the committed branch.
    const [clone] = readdirSync(fixture.scratch);
    expect(clone).toBeDefined();
    const clonePath = join(fixture.scratch, clone as string);
    expect(text).toContain(clonePath);
    expect(gitText(clonePath, "rev-parse", "--abbrev-ref", "HEAD")).toBe(BRANCH);
  });

  test("gh installed but not signed in prints the commands too", async () => {
    const remote = await makeRegistry();
    const ext = await makeExtension("ext");
    const t = tools("unauthed");
    const code = await runExtensionPublish([ext, "--registry-repo", REPO], deps(t.run, remote));
    expect(code).toBe(0);
    expect(fixture.out.join("")).toContain(`git push fork ${BRANCH}`);
    expect(t.calls.filter((c) => c.cmd === "gh").map((c) => c.args[0])).toEqual(["auth"]);
  });

  test("refuses a version already in the index before writing to git", async () => {
    const pair = generateEd25519Keypair();
    const indexed = await makeExtension("indexed", { pair });
    const remote = await makeRegistry({ indexed: [indexed] });
    const ext = await makeExtension("ext", { pair });
    const t = tools("authed");
    const code = await runExtensionPublish([ext, "--registry-repo", REPO], deps(t.run, remote));
    expect(code).toBe(2);
    expect(fixture.err.join("")).toContain("ERR_REGISTRY_VERSION_EXISTS: ");
    expect(wroteToGit(t.calls)).toBe(false);
    expect(readdirSync(fixture.scratch)).toEqual([]);
  });

  test("refuses a publisher whose key changed before writing to git", async () => {
    const indexed = await makeExtension("indexed");
    const remote = await makeRegistry({ indexed: [indexed] });
    const ext = await makeExtension("ext", { version: "1.1.0" });
    const t = tools("authed");
    const code = await runExtensionPublish([ext, "--registry-repo", REPO], deps(t.run, remote));
    expect(code).toBe(2);
    expect(fixture.err.join("")).toContain("ERR_REGISTRY_PUBLISHER_KEY_CONFLICT: ");
    expect(wroteToGit(t.calls)).toBe(false);
  });

  describe("--statement", () => {
    type Pair = { privkey: Uint8Array; pubkey: Uint8Array };

    async function rotationFile(from: Pair, to: Pair, name = "rotation.json") {
      const fromKey = encodeBase64(from.pubkey);
      const s = await signTrustStatement(
        {
          kind: "key.rotate",
          issuedAt: "2026-10-26T12:00:00Z",
          signerKey: fromKey,
          publisherId: "acme",
          fromKey,
          toKey: encodeBase64(to.pubkey),
        },
        from.privkey,
      );
      const path = join(fixture.tmp, name);
      writeFileSync(path, JSON.stringify(s, null, 2));
      return { path, id: trustStatementId(s) };
    }

    test("a rotation rides the publish: statements/<id>.json is on the branch beside the three files", async () => {
      const oldPair = generateEd25519Keypair();
      const newPair = generateEd25519Keypair();
      const remote = await makeRegistry({
        indexed: [await makeExtension("indexed", { pair: oldPair })],
      });
      const ext = await makeExtension("ext", { version: "1.1.0", pair: newPair });
      const rot = await rotationFile(oldPair, newPair);
      const t = tools("authed");
      const code = await runExtensionPublish(
        [ext, "--registry-repo", REPO, "--statement", rot.path],
        deps(t.run, remote),
      );
      expect(fixture.err.join("")).toBe("");
      expect(code).toBe(0);
      const branch = "publish/acme/tool/1.1.0";
      const changed = gitText(t.fork, "show", "--name-only", "--format=", branch).split("\n");
      expect(changed.sort()).toEqual([
        "extensions/acme/tool/1.1.0/manifest.json",
        "extensions/acme/tool/1.1.0/package.tgz",
        "extensions/acme/tool/1.1.0/publish-request.json",
        `statements/${rot.id}.json`,
      ]);
      const pr = t.calls.find((c) => c.cmd === "gh" && c.args[0] === "pr")?.args ?? [];
      expect(pr[11]).toContain(rot.id.slice(0, 12));
    });

    test("without the rotation the publish is refused with the --statement hint, before writing to git", async () => {
      const oldPair = generateEd25519Keypair();
      const remote = await makeRegistry({
        indexed: [await makeExtension("indexed", { pair: oldPair })],
      });
      const ext = await makeExtension("ext", { version: "1.1.0" });
      const t = tools("authed");
      expect(await runExtensionPublish([ext, "--registry-repo", REPO], deps(t.run, remote))).toBe(
        2,
      );
      expect(fixture.err.join("")).toContain("--statement");
      expect(wroteToGit(t.calls)).toBe(false);
    });

    test("a statement the registry would not admit refuses before writing to git", async () => {
      const oldPair = generateEd25519Keypair();
      const remote = await makeRegistry({
        indexed: [await makeExtension("indexed", { pair: oldPair })],
      });
      const ext = await makeExtension("ext", { version: "1.1.0", pair: oldPair });
      const stranger = await rotationFile(generateEd25519Keypair(), generateEd25519Keypair());
      const t = tools("authed");
      const code = await runExtensionPublish(
        [ext, "--registry-repo", REPO, "--statement", stranger.path],
        deps(t.run, remote),
      );
      expect(code).toBe(2);
      expect(fixture.err.join("")).toContain("would not admit");
      expect(wroteToGit(t.calls)).toBe(false);
    });

    test("an unreadable statement file refuses before anything else", async () => {
      const remote = await makeRegistry();
      const ext = await makeExtension("ext");
      const t = tools("authed");
      const code = await runExtensionPublish(
        [ext, "--registry-repo", REPO, "--statement", join(fixture.tmp, "missing.json")],
        deps(t.run, remote),
      );
      expect(code).toBe(2);
      expect(fixture.err.join("")).toContain("missing.json");
      expect(wroteToGit(t.calls)).toBe(false);
    });

    test("names the publisher's other extensions still bound to the old key", async () => {
      const oldPair = generateEd25519Keypair();
      const newPair = generateEd25519Keypair();
      const remote = await makeRegistry({
        indexed: [
          await makeExtension("indexed", { pair: oldPair }),
          await makeExtension("sibling", { id: "acme/other", pair: oldPair }),
        ],
      });
      const ext = await makeExtension("ext", { version: "1.1.0", pair: newPair });
      const rot = await rotationFile(oldPair, newPair);
      const t = tools("authed");
      const code = await runExtensionPublish(
        [ext, "--registry-repo", REPO, "--statement", rot.path],
        deps(t.run, remote),
      );
      expect(code).toBe(0);
      const text = fixture.out.join("");
      expect(text).toContain("acme/other");
      expect(text).toContain("republish");
    });
  });

  test("normaliseRemoteUrl equates the GitHub https and ssh forms, case-insensitively", () => {
    const want = "github.com/acme/registry";
    for (const url of [
      "https://github.com/acme/registry",
      "https://github.com/Acme/Registry.git",
      "https://github.com/acme/registry/",
      "git@github.com:acme/registry.git",
      "ssh://git@github.com/acme/registry.git",
    ]) {
      expect(normaliseRemoteUrl(url)).toBe(want);
    }
    expect(normaliseRemoteUrl("https://github.com/acme/other.git")).not.toBe(want);
  });

  test("usage errors exit 2", async () => {
    const t = tools("authed");
    const d = deps(t.run, "unused");
    expect(await runExtensionPublish([], d)).toBe(2);
    expect(await runExtensionPublish(["dir"], d)).toBe(2);
    expect(await runExtensionPublish(["dir", "--registry-repo", "not a repo"], d)).toBe(2);
    expect(
      await runExtensionPublish(["dir", "--registry-repo", REPO, "--channel", "gamma"], d),
    ).toBe(2);
    expect(await runExtensionPublish(["dir", "--registry-repo", REPO, "--bogus"], d)).toBe(2);
    expect(await runExtensionPublish(["dir", "--registry-repo", "acme/."], d)).toBe(2);
    expect(await runExtensionPublish(["dir", "--registry-repo", "acme/.."], d)).toBe(2);
    expect(fixture.err.join("")).toContain("--channel must be stable or beta");
    expect(t.calls).toEqual([]);
  });
});

describe("runTool", () => {
  test("runs git with argv and returns its output", async () => {
    const r = await runTool("git", ["--version"], { cwd: fixture.tmp });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("git version");
  });

  test("a tool that cannot start reports exit 127", async () => {
    const r = await runTool("git", ["--version"], { cwd: join(fixture.tmp, "missing-dir") });
    expect(r.code).toBe(TOOL_NOT_STARTED);
    expect(r.stderr).toContain("could not be started");
  });
});
