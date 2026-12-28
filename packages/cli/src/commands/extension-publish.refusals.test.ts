import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunTool } from "../lib/run-git.ts";
import { runExtensionPublish } from "./extension-publish.ts";
import {
  BRANCH,
  git,
  gitText,
  REPO,
  setupExtensionPublishTests,
  subcommand,
  wroteToGit,
} from "./testing/extension-publish.test-helpers.ts";

const fixture = setupExtensionPublishTests();
const { makeExtension, makeRegistry, tools, deps } = fixture;

describe("nimbus extension publish", () => {
  test("refuses a non-namespaced id when gh-pages' config requires one", async () => {
    const remote = await makeRegistry({ requireNamespace: true });
    const ext = await makeExtension("ext", { id: "tool" });
    const t = tools("authed");
    const code = await runExtensionPublish([ext, "--registry-repo", REPO], deps(t.run, remote));
    expect(code).toBe(2);
    expect(fixture.err.join("")).toContain("ERR_REGISTRY_NAMESPACE_REQUIRED: ");
    expect(wroteToGit(t.calls)).toBe(false);
  });

  test("refuses an index whose signature does not verify against its own root key", async () => {
    const remote = await makeRegistry({ tamper: true });
    const ext = await makeExtension("ext");
    const t = tools("authed");
    const code = await runExtensionPublish([ext, "--registry-repo", REPO], deps(t.run, remote));
    expect(code).toBe(2);
    expect(fixture.err.join("")).toContain("ERR_REGISTRY_SIGNATURE_INVALID: ");
    expect(wroteToGit(t.calls)).toBe(false);
  });

  test("refuses a registry with no gh-pages branch as not initialised", async () => {
    const remote = await makeRegistry({ ghPages: false });
    const ext = await makeExtension("ext");
    const t = tools("authed");
    const code = await runExtensionPublish([ext, "--registry-repo", REPO], deps(t.run, remote));
    expect(code).toBe(2);
    expect(fixture.err.join("")).toContain("not initialised");
    expect(wroteToGit(t.calls)).toBe(false);
  });

  test("refuses a --clone with uncommitted changes", async () => {
    const remote = await makeRegistry();
    const ext = await makeExtension("ext");
    const clone = join(fixture.tmp, "dirty");
    git(fixture.tmp, "clone", remote, clone);
    writeFileSync(join(clone, "stray.txt"), "x");
    const t = tools("authed");
    const code = await runExtensionPublish(
      [ext, "--registry-repo", REPO, "--clone", clone],
      deps(t.run, remote),
    );
    expect(code).toBe(2);
    expect(fixture.err.join("")).toContain("not clean");
    expect(wroteToGit(t.calls)).toBe(false);
  });

  test("refuses a --clone whose origin is not the registry, before writing to git", async () => {
    const remote = await makeRegistry();
    const other = join(fixture.tmp, "other.git");
    git(fixture.tmp, "clone", "--bare", remote, other);
    const clone = join(fixture.tmp, "other-clone");
    git(fixture.tmp, "clone", other, clone);
    const ext = await makeExtension("ext");
    const t = tools("authed");
    const code = await runExtensionPublish(
      [ext, "--registry-repo", REPO, "--clone", clone],
      deps(t.run, remote),
    );
    expect(code).toBe(2);
    expect(fixture.err.join("")).toContain("origin is");
    expect(wroteToGit(t.calls)).toBe(false);
    expect(t.calls.some((c) => c.args[0] === "fetch")).toBe(false);
  });

  test("refuses a branch publish/<id>/<version> that already exists in the clone", async () => {
    const remote = await makeRegistry();
    const clone = join(fixture.tmp, "my-clone");
    git(fixture.tmp, "clone", remote, clone);
    git(clone, "branch", BRANCH);
    const ext = await makeExtension("ext");
    const t = tools("authed");
    const code = await runExtensionPublish(
      [ext, "--registry-repo", REPO, "--clone", clone],
      deps(t.run, remote),
    );
    expect(code).toBe(2);
    expect(fixture.err.join("")).toContain(`branch ${BRANCH} already exists`);
    expect(wroteToGit(t.calls)).toBe(false);
  });

  test("an existing fork remote is reused, not re-forked", async () => {
    const remote = await makeRegistry();
    const clone = join(fixture.tmp, "my-clone");
    git(fixture.tmp, "clone", remote, clone);
    const t = tools("authed");
    git(fixture.tmp, "init", "--bare", "-b", "main", t.fork);
    git(clone, "remote", "add", "fork", t.fork);
    const ext = await makeExtension("ext");
    const code = await runExtensionPublish(
      [ext, "--registry-repo", REPO, "--clone", clone],
      deps(t.run, remote),
    );
    expect(fixture.err.join("")).toBe("");
    expect(code).toBe(0);
    const ghCalls = t.calls.filter((c) => c.cmd === "gh").map((c) => c.args.slice(0, 2));
    expect(ghCalls).toEqual([
      ["auth", "status"],
      ["pr", "create"],
    ]);
    expect(gitText(t.fork, "rev-parse", "--verify", BRANCH)).toMatch(/^[0-9a-f]{40}$/);
  });

  test("refuses a version already merged on the default branch and waiting to be signed", async () => {
    const remote = await makeRegistry({ onMain: true });
    const ext = await makeExtension("ext");
    const t = tools("authed");
    const code = await runExtensionPublish([ext, "--registry-repo", REPO], deps(t.run, remote));
    expect(code).toBe(2);
    expect(fixture.err.join("")).toContain("is already on main, waiting to be signed");
    expect(wroteToGit(t.calls)).toBe(false);
  });

  test("falls back to the default branch's config when gh-pages has none", async () => {
    const remote = await makeRegistry({ mainConfig: true });
    const ext = await makeExtension("ext", { id: "tool" });
    const t = tools("authed");
    const code = await runExtensionPublish([ext, "--registry-repo", REPO], deps(t.run, remote));
    expect(code).toBe(2);
    expect(fixture.err.join("")).toContain("ERR_REGISTRY_NAMESPACE_REQUIRED: ");
    expect(wroteToGit(t.calls)).toBe(false);
  });

  test("a namespace rule present only on the default branch refuses even when gh-pages' config allows it", async () => {
    const remote = await makeRegistry({ requireNamespace: false, mainConfig: true });
    const ext = await makeExtension("ext", { id: "tool" });
    const t = tools("authed");
    const code = await runExtensionPublish([ext, "--registry-repo", REPO], deps(t.run, remote));
    expect(code).toBe(2);
    expect(fixture.err.join("")).toContain("ERR_REGISTRY_NAMESPACE_REQUIRED: ");
    expect(wroteToGit(t.calls)).toBe(false);
  });

  test("overrides only the identity key git does not set", async () => {
    const remote = await makeRegistry();
    const ext = await makeExtension("ext");
    const t = tools("authed");
    const commits: string[][] = [];
    const run: RunTool = async (cmd, args, opts) => {
      if (cmd === "git" && args[0] === "config" && args[2] === "user.name") {
        return { code: 1, stdout: "", stdoutBytes: new Uint8Array(), stderr: "" };
      }
      if (cmd === "git" && args[0] === "config" && args[2] === "user.email") {
        const stdout = "author@example.invalid\n";
        return { code: 0, stdout, stdoutBytes: new TextEncoder().encode(stdout), stderr: "" };
      }
      if (cmd === "git" && subcommand(args) === "commit") {
        commits.push(args);
        // The real commit still needs an email on a machine whose git has none.
        return t.run(cmd, ["-c", "user.email=author@example.invalid", ...args], opts);
      }
      return t.run(cmd, args, opts);
    };
    const code = await runExtensionPublish(
      [ext, "--registry-repo", REPO, "--no-pr"],
      deps(run, remote),
    );
    expect(fixture.err.join("")).toBe("");
    expect(code).toBe(0);
    expect(commits).toHaveLength(1);
    const argv = commits[0] ?? [];
    expect(argv).toContain("user.name=acme (nimbus extension publish)");
    expect(argv.some((a) => a.startsWith("user.email="))).toBe(false);
  });
});
