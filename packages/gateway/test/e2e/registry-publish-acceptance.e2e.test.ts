// Extension publishing, end to end (registry publishing design § 8): an author scaffolds a
// namespaced extension, builds it, makes a key, signs it and publishes it into a local clone of a
// git-repository registry; the registry action's `check` passes the publish branch; the branch is
// merged; the action's `sign` signs it onto `gh-pages`; and a REAL gateway adds that `gh-pages`
// tree as a registry, installs the extension from it, approves it to run and lists its `echo`
// tool from the running, sandboxed child. Every other test for publishing stops at one seam (the
// validator, the action against fixture extensions, the CLI against a fake `gh`); this one proves
// the seams fit: what `scaffold` writes, `publish` accepts; what `publish` commits, `check` and
// `sign` accept; what `sign` pushes, the gateway verifies, installs and RUNS.
//
// Every author and maintainer step is the real CLI as a subprocess (`bun <cli>/src/index.ts …`);
// the action is its real entry point as a subprocess, with its inputs as the runner's `INPUT_*`
// variables. Gateway steps that the CLI only allows at a terminal (`registry add`, `extension
// approve`: no --yes, TTY-only CLI guards) are answered over a raw local-owner socket, as
// registry-acceptance.e2e and extension-runtime.e2e do; `extension install` and `connector tools`
// are the CLI again, pointed at this test's gateway through an isolated `gateway.json`.
//
// The registry lives in a local bare repository. `publish --clone` requires the clone's `origin`
// to BE the GitHub repository it targets, so the clone's origin is `git@github.com:<repo>.git`
// and its `core.sshCommand` is a fake ssh that serves the local bare repository. That holds only
// while nothing overrides the repository's own setting, so every child that runs git gets an
// isolated environment: no system or global git config (a developer's `insteadOf` could turn the
// origin back into https://github.com), and no `GIT_SSH_COMMAND`/`GIT_SSH`/`GIT_CONFIG_*`, which
// would take precedence. A bypass would make a real connection attempt, so it is guarded rather
// than tolerated: the fake records every invocation and that record is asserted, and a positive
// control shows an outer `GIT_SSH_COMMAND` never reaches the publish.
//
// The publisher id is unique per run: an install caches the publisher key in the Vault, which on
// macOS/Linux is the machine-global keychain. The cached key is evicted afterwards. Embeddings are
// skipped (NIMBUS_SKIP_EMBEDDING_RUNTIME=1); nothing here needs the index.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evictPublisherKey } from "../../src/extensions/publisher-keys.ts";
import type { PlatformPaths } from "../../src/platform/paths.ts";
import { testProfileFolders } from "../../src/testing/platform-folders.ts";
import { createNimbusVault } from "../../src/vault/factory.ts";
import { rmDirWithRetry } from "../helpers/rm-dir-with-retry.ts";
import {
  canConfineNoNetwork,
  IS_CI,
  installDefaultHelper,
} from "./_fixtures/confined-spawn.test-helpers.ts";
import {
  ACTION_REF,
  bootPublishGateway,
  createPublishWorkspace,
  describeRun,
  EXT_NAME,
  EXT_VERSION,
  linkBuildDependencies,
  REGISTRY_NAME,
  REGISTRY_REPO,
  run,
} from "./_fixtures/registry-publish-workspace.test-helpers.ts";
import { TestIpcClient } from "./_fixtures/scripted-ipc-client.test-helpers.ts";

// The whole chain builds, packs, clones, signs and boots a gateway: each step can take seconds
// on a dev machine and far longer on a CI runner, so every step gets a generous timeout.
const STEP_TIMEOUT_MS = 180_000;

const sandboxAvailable = await canConfineNoNetwork("registry-publish-acceptance-probe");

/** A skip and a pass read the same in a CI summary; on CI an unconfinable sandbox fails by name. */
describe.skipIf(sandboxAvailable || !IS_CI)(
  "registry publish acceptance — CI sandbox precondition",
  () => {
    test("fails loudly instead of silently skipping the run step", () => {
      expect(
        "registry-publish-acceptance: CI precondition unmet -- the platform sandbox cannot confine " +
          "a no-network policy, so the published extension cannot be run. Install this platform's " +
          "sandbox dependency (scripts/linux/install-sandbox-deps.sh on Linux, " +
          "build:sandbox-helper:win32 on Windows).",
      ).toBeNull();
    });
  },
);

describe("publish to run: scaffold → sign → publish → check → merge → sign → install → run", () => {
  const tmp = mkdtempSync(join(tmpdir(), "nimbus-pubacc-e2e-"));
  const publisherId = `e2e-pub-${randomUUID().slice(0, 8)}`;
  const extensionId = `${publisherId}/${EXT_NAME}`;
  const branch = `publish/${extensionId}/${EXT_VERSION}`;

  const {
    user,
    authorDir,
    project,
    publisherKey,
    registryKey,
    registryDir,
    initSite,
    origin,
    originUrl,
    publishClone,
    signWorkspace,
    servedSite,
    emptyGitConfig,
    isolatedEnv,
    cliEnv,
    git,
    uploadPackCount,
    cliDataDir,
    cli,
    action,
    writeFakeSsh,
    writeTrapSsh,
    posix,
  } = createPublishWorkspace(tmp);

  beforeAll(() => {
    for (const d of Object.values(user)) mkdirSync(d, { recursive: true });
    writeFileSync(emptyGitConfig, "");
    mkdirSync(authorDir, { recursive: true });
  });

  afterAll(() => {
    try {
      rmDirWithRetry(tmp);
    } catch {
      /* a Windows handle held past the retries; the dir is unique to this run */
    }
  });

  test(
    "step 1: scaffold extension --publisher writes a namespaced extension that builds",
    async () => {
      const scaffold = await cli(
        ["scaffold", "extension", EXT_NAME, "--publisher", publisherId],
        authorDir,
      );
      expect(scaffold.code, describeRun("scaffold", scaffold)).toBe(0);
      const manifest = JSON.parse(
        readFileSync(join(project, "nimbus.extension.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(manifest).toMatchObject({
        id: extensionId,
        version: EXT_VERSION,
        entry: "dist/index.js",
        publisher: { id: publisherId },
      });

      linkBuildDependencies(project);
      const build = await run(["bun", "run", "build"], project, cliEnv());
      expect(build.code, describeRun("bun run build", build)).toBe(0);
      expect(existsSync(join(project, "dist", "index.js"))).toBe(true);
    },
    STEP_TIMEOUT_MS,
  );

  test(
    "step 2: extension keygen makes a key and extension sign records it and signs",
    async () => {
      const keygen = await cli(["extension", "keygen", "--out", publisherKey], authorDir);
      expect(keygen.code, describeRun("keygen", keygen)).toBe(0);
      const pubkey = keygen.stdout.trim();
      expect(pubkey).toMatch(/^[A-Za-z0-9+/]{43}=$/);

      const sign = await cli(["extension", "sign", project, "--key", publisherKey], authorDir);
      expect(sign.code, describeRun("extension sign", sign)).toBe(0);
      const manifest = JSON.parse(
        readFileSync(join(project, "nimbus.extension.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(manifest["publisher"]).toEqual({ id: publisherId, key: pubkey });
      expect(typeof manifest["signature"]).toBe("string");
    },
    STEP_TIMEOUT_MS,
  );

  test(
    "registry setup: maintain init --github writes the repository, pushed as main + gh-pages",
    async () => {
      const init = await cli(
        [
          "registry",
          "maintain",
          "init",
          registryDir,
          "--github",
          "--action-ref",
          ACTION_REF,
          "--key",
          registryKey,
          "--site",
          initSite,
        ],
        tmp,
      );
      expect(init.code, describeRun("registry maintain init --github", init)).toBe(0);
      expect(init.stdout).toContain(`action pin:  ${ACTION_REF}`);
      for (const rel of [
        ".github/workflows/registry-check.yml",
        ".github/workflows/registry-sign.yml",
        "nimbus-registry.json",
        "extensions/.gitattributes",
      ]) {
        expect(existsSync(join(registryDir, ...rel.split("/")))).toBe(true);
      }
      expect(existsSync(join(registryDir, "index.json"))).toBe(false);
      expect(
        readFileSync(join(registryDir, ".github/workflows/registry-sign.yml"), "utf8"),
      ).toContain(ACTION_REF);

      git(tmp, "init", "-q", "--bare", "-b", "main", origin);
      git(registryDir, "init", "-q", "-b", "main");
      git(registryDir, "add", "-A");
      git(registryDir, "commit", "-q", "-m", "registry init");
      git(registryDir, "remote", "add", "origin", originUrl);
      git(registryDir, "push", "-q", "origin", "main");

      git(initSite, "init", "-q", "-b", "gh-pages");
      git(initSite, "add", "-A");
      git(initSite, "commit", "-q", "-m", "initial site");
      git(initSite, "push", "-q", originUrl, "gh-pages");
      expect(git(origin, "show", "gh-pages:index.json")).toContain('"sequence": 1');
    },
    STEP_TIMEOUT_MS,
  );

  test(
    "step 3: extension publish --no-pr commits the publish branch in a clone of the registry",
    async () => {
      git(tmp, "clone", "-q", "--branch", "main", originUrl, publishClone);
      // The clone's origin is the GitHub repository the publish targets; the fake ssh serves it
      // from the local bare repository (see the module comment).
      const fakeSsh = writeFakeSsh();
      git(publishClone, "config", "core.sshCommand", `sh '${posix(fakeSsh)}'`);
      git(publishClone, "config", "ssh.variant", "simple");
      git(publishClone, "remote", "set-url", "origin", `git@github.com:${REGISTRY_REPO}.git`);

      const { trapSsh, trapMarker } = writeTrapSsh();
      const trapCommand = `sh '${posix(trapSsh)}'`;
      // Positive control: an inherited GIT_SSH_COMMAND DOES beat the clone's core.sshCommand, so
      // "the marker stays absent" below is evidence of the scrub, not of an inert trap.
      const control = Bun.spawnSync(["git", "ls-remote", "origin"], {
        cwd: publishClone,
        env: isolatedEnv(process.env, { GIT_SSH_COMMAND: trapCommand }),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
      });
      expect(control.exitCode).not.toBe(0);
      expect(existsSync(trapMarker)).toBe(true);
      rmSync(trapMarker, { force: true });

      // The publish runs from an OUTER environment that carries the trap; the CLI's env drops it.
      const publish = await cli(
        [
          "extension",
          "publish",
          project,
          "--registry-repo",
          REGISTRY_REPO,
          "--clone",
          publishClone,
          "--no-pr",
        ],
        authorDir,
        undefined,
        { ...process.env, GIT_SSH_COMMAND: trapCommand },
      );
      expect(publish.code, describeRun("extension publish", publish)).toBe(0);
      expect(existsSync(trapMarker)).toBe(false);
      expect(publish.stdout).toContain(
        `Committed ${extensionId}@${EXT_VERSION} on branch ${branch}`,
      );
      // Every fetch went through the fake: the publish read the registry, and nothing else served it.
      expect(uploadPackCount()).toBeGreaterThan(0);

      expect(git(publishClone, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe(branch);
      const added = git(publishClone, "diff", "--name-only", "origin/main", "HEAD")
        .trim()
        .split("\n")
        .sort();
      const base = `extensions/${extensionId}/${EXT_VERSION}`;
      expect(added).toEqual(
        [`${base}/manifest.json`, `${base}/package.tgz`, `${base}/publish-request.json`].sort(),
      );
    },
    STEP_TIMEOUT_MS,
  );

  test(
    "step 4: the registry action's check passes the publish branch",
    async () => {
      // The clone stands in for the pull request's checkout: HEAD is the publish branch.
      const fetchesBefore = uploadPackCount();
      const check = await action("check", publishClone, { GITHUB_BASE_REF: "main" });
      const out = `${check.stdout}${check.stderr}`;
      expect(out).not.toContain("::error::");
      expect(check.code, describeRun("action check", check)).toBe(0);
      // It really validated this publish (an exit 0 alone would also cover a no-op)…
      expect(check.stdout).toContain(`check passed: ${extensionId}@${EXT_VERSION}`);
      expect(readFileSync(join(tmp, "summary-check.md"), "utf8")).toContain(
        `## Registry publish: \`${extensionId}@${EXT_VERSION}\``,
      );
      // …and its fetch of the base and gh-pages went through the fake ssh too.
      expect(uploadPackCount()).toBeGreaterThan(fetchesBefore);
    },
    STEP_TIMEOUT_MS,
  );

  test(
    "step 5: the publish branch is merged into main and pushed",
    () => {
      git(registryDir, "fetch", "-q", publishClone, `+refs/heads/${branch}:refs/heads/pr`);
      git(registryDir, "merge", "-q", "--no-ff", "pr", "-m", `Merge ${branch}`);
      git(registryDir, "push", "-q", "origin", "main");
      expect(
        git(origin, "ls-tree", "-r", "--name-only", "main", `extensions/${publisherId}`),
      ).toContain(`${EXT_VERSION}/package.tgz`);
    },
    STEP_TIMEOUT_MS,
  );

  test(
    "step 6: the registry action's sign signs it onto gh-pages",
    async () => {
      git(tmp, "clone", "-q", "--branch", "main", originUrl, signWorkspace);
      const rootKey = readFileSync(registryKey, "utf8").trim();
      const sign = await action("sign", signWorkspace, { "INPUT_ROOT-KEY": rootKey });
      const out = `${sign.stdout}${sign.stderr}`;
      expect(out).not.toContain("::error::");
      expect(out).not.toContain("::warning::");
      expect(sign.code, describeRun("action sign", sign)).toBe(0);
      expect(readFileSync(join(tmp, "summary-sign.md"), "utf8")).toContain(
        `\`${extensionId}@${EXT_VERSION}\``,
      );

      git(tmp, "clone", "-q", "--branch", "gh-pages", originUrl, servedSite);
      const index = JSON.parse(readFileSync(join(servedSite, "index.json"), "utf8")) as {
        sequence: number;
        extensions: Record<string, unknown>;
      };
      expect(index.sequence).toBe(2);
      expect(Object.keys(index.extensions)).toEqual([extensionId]);
    },
    STEP_TIMEOUT_MS,
  );

  describe("step 7: a real gateway adds the gh-pages tree, installs and runs the extension", () => {
    const paths: PlatformPaths = {
      ...testProfileFolders(join(tmp, "gw", "config"), join(tmp, "gw", "data")),
      logDir: join(tmp, "gw", "logs"),
      socketPath:
        process.platform === "win32"
          ? `\\\\.\\pipe\\nimbus-pubacc-${String(process.pid)}-${randomUUID().slice(0, 8)}`
          : join(tmp, "gw.sock"),
      extensionsDir: join(tmp, "gw", "extensions"),
      tempDir: join(tmp, "gw", "tmp"),
      sandboxDir: join(tmp, "gw", "sandbox"),
    };
    let proc: ReturnType<typeof Bun.spawn> | undefined;
    let restoreHelper: () => void = () => {};
    let serviceId = "";
    const client = new TestIpcClient();
    /** The action type of every consent prompt raised on the socket client, in order (all approved). */
    const prompts: string[] = [];

    async function promptsDuring(fn: () => Promise<unknown>): Promise<string[]> {
      const before = prompts.length;
      await fn();
      return prompts.slice(before);
    }

    beforeAll(async () => {
      restoreHelper = installDefaultHelper();
      for (const d of [paths.configDir, paths.dataDir]) mkdirSync(d, { recursive: true });
      proc = await bootPublishGateway(paths);
      // The CLI finds this gateway through its (isolated) data dir, never the developer's.
      mkdirSync(cliDataDir(), { recursive: true });
      writeFileSync(
        join(cliDataDir(), "gateway.json"),
        JSON.stringify({ pid: proc.pid, socketPath: paths.socketPath }),
      );
      await client.connect(paths.socketPath);
      client.onNotification("consent.request", (params) => {
        const type = /^Type: (\S+)$/m.exec(String(params["prompt"] ?? ""))?.[1] ?? "unknown";
        prompts.push(type);
        // A socket closed by teardown rejects the reply; that must not surface as unhandled.
        void client
          .call("consent.respond", { requestId: params["requestId"], approved: true })
          .catch(() => {});
      });
    }, STEP_TIMEOUT_MS);

    afterAll(async () => {
      client.clearNotificationHandlers();
      client.close();
      proc?.kill();
      await proc?.exited.catch(() => {});
      restoreHelper();
      try {
        // The install cached this run's publisher key; on macOS/Linux that is the real keychain.
        await evictPublisherKey(await createNimbusVault(paths), publisherId);
      } catch {
        /* best-effort -- the key is unique to this run and harmless if left */
      }
    });

    test(
      "registry add pins the signed gh-pages tree's root key (owner approval over the socket)",
      async () => {
        let added: { name: string; rootFingerprint: string; extensionCount: number } | undefined;
        const raised = await promptsDuring(async () => {
          added = await client.call("registry.add", { name: REGISTRY_NAME, url: servedSite });
        });
        expect(raised).toEqual(["registry.add"]);
        expect(added).toMatchObject({ name: REGISTRY_NAME, extensionCount: 1 });
      },
      STEP_TIMEOUT_MS,
    );

    test(
      "nimbus extension install <id> installs it from the registry (scripted owner approval)",
      async () => {
        const consent = join(tmp, "install-consent.jsonl");
        writeFileSync(consent, `${JSON.stringify({ approved: true })}\n`);
        const install = await cli(["extension", "install", extensionId], tmp, {
          NIMBUS_SCRIPT_CONSENT_SOURCE: consent,
        });
        expect(install.code, describeRun("extension install", install)).toBe(0);
        expect(install.stdout).toContain(`[consent.request]`);
        expect(install.stdout).toContain(
          `installed ${extensionId}@${EXT_VERSION} from registry ${REGISTRY_NAME}`,
        );
        const list = await client.call<{
          extensions: Array<{ id: string; version: string; runState: string }>;
        }>("extension.list", {});
        expect(list.extensions.find((e) => e.id === extensionId)).toMatchObject({
          version: EXT_VERSION,
          runState: "no_grant",
        });
      },
      STEP_TIMEOUT_MS,
    );

    describe.skipIf(!sandboxAvailable)(
      "run (skipped where this platform's sandbox cannot confine a no-network policy)",
      () => {
        test(
          "extension approve grants it a service id (owner approval over the socket)",
          async () => {
            let out: { serviceId: string } | undefined;
            const raised = await promptsDuring(async () => {
              out = await client.call<{ serviceId: string }>("extension.approveRun", {
                id: extensionId,
              });
            });
            expect(raised).toEqual(["extension.run"]);
            serviceId = out?.serviceId ?? "";
            expect(serviceId).toMatch(/^ext_/);
          },
          STEP_TIMEOUT_MS,
        );

        test(
          "nimbus connector tools ext_… spawns the sandboxed extension and lists echo",
          async () => {
            const tools = await cli(["connector", "tools", serviceId, "--json"], tmp);
            expect(tools.code, describeRun("connector tools", tools)).toBe(0);
            const parsed = JSON.parse(tools.stdout) as { tools: Array<{ name: string }> };
            expect(parsed.tools.map((t) => t.name)).toContain("echo");

            // And it answers: one call through the owner's I42 prompt, echoing its input back.
            const outcome = await client.call<{ status: string; result?: unknown }>(
              "connector.userMcpCall",
              { serviceId, tool: "echo", input: { text: "published and running" } },
            );
            expect(outcome.status).toBe("ok");
            expect(JSON.stringify(outcome.result)).toContain("published and running");
          },
          STEP_TIMEOUT_MS,
        );
      },
    );
  });
});
