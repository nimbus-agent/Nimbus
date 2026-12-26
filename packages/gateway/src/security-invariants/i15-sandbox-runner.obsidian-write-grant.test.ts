import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { REPO_ROOT, read } from "../../test/helpers/security-invariants.ts";
import { MESH } from "./testing/i15-sandbox-runner.test-helpers.ts";

describe("I15 — SandboxRunner is intrinsic to every extension spawn", () => {
  describe("the Obsidian write grant (Phase 9.7 B4b)", () => {
    /** The text of `function <name>(` up to the next top-level declaration, comments stripped. */
    function fnBody(src: string, name: string): string {
      const code = stripComments(src);
      const at = code.search(new RegExp(String.raw`(async\s+)?function ${name}\(`));
      expect(at).toBeGreaterThanOrEqual(0);
      const next = code.slice(at + 1).search(/\n(export\s+)?(async\s+)?function\s/);
      return next < 0 ? code.slice(at) : code.slice(at, at + 1 + next);
    }

    test("the write list is today's daily-note FILES behind the live approval, or nothing", async () => {
      const src = await read(`${MESH}../connector-spawns/obsidian.ts`);
      const decide = fnBody(src, "obsidianWritePathsFor");
      // The approval is consulted first; without it the list is the empty literal.
      expect(decide).toMatch(
        /if \(deps === undefined \|\| !obsidianWriteGrantApproved\(ctx\)\) return \{ paths: \[\] \};/,
      );
      expect(decide).toMatch(/const grant = obsidianDailyNoteGrant\(roots, deps\);/);
      expect(decide).toMatch(/return \{ paths: grant\.files, day: grant\.day \};/);
      // The grant is files only: the daily-note module never hands out a vault (owner ruling).
      const dn = stripComments(
        await read("packages/gateway/src/connectors/lazy-mesh/obsidian-daily-note-grant.ts"),
      );
      expect(dn).toMatch(/if \("file" in r\) files\.push\(r\.file\);/);
      expect(dn).not.toMatch(/files\.push\(vault\)/);
      expect(dn).toMatch(
        /const CONFIG_DIRS: ReadonlySet<string> = new Set\(\["\.obsidian", "\.git"\]\);/,
      );
      const approved = fnBody(src, "obsidianWriteGrantApproved");
      expect(approved).toMatch(/ctx\.obsidianWriteGrantEnabled/);
      const start = fnBody(src, "startObsidianMcp");
      expect(start).toMatch(/const grant = obsidianWritePathsFor\(ctx, vaultPaths\);/);
      expect(start).toMatch(/const writePaths = grant\.paths;/);
      // The day-rollover refresh runs before the live-client reuse check.
      expect(start.indexOf("ctx.obsidianRefreshStale?.()")).toBeGreaterThan(0);
      expect(start.indexOf("ctx.obsidianRefreshStale?.()")).toBeLessThan(
        start.indexOf("ctx.getLazyClient(slotKey) !== undefined"),
      );
      expect(start).toMatch(/obsidianSpawnManifest\(vaultPaths, writePaths\)/);
      // The pre-spawn hook (the Windows revoke) is awaited BEFORE the client is created.
      expect(start.indexOf("await ctx.obsidianPreSpawn(")).toBeGreaterThan(0);
      expect(start.indexOf("await ctx.obsidianPreSpawn(")).toBeLessThan(
        start.search(/occupySlot\(|setLazyClient\(/),
      );
      const manifest = fnBody(src, "obsidianSpawnManifest");
      expect(manifest).toMatch(
        /write: \[\.\.\.obsidianBase\.permissions\.filesystem\.write, \.\.\.writePaths\]/,
      );
      expect(manifest).toMatch(
        /read: \[\.\.\.obsidianBase\.permissions\.filesystem\.read, \.\.\.roots\]/,
      );
    });

    test("every first-party manifest declares write: [] (derived from the table)", async () => {
      const { FIRST_PARTY_MANIFESTS } = await import(
        "../connectors/lazy-mesh/first-party-manifests.ts"
      );
      const entries = Object.entries(FIRST_PARTY_MANIFESTS);
      expect(entries.length).toBeGreaterThanOrEqual(50);
      expect(entries.filter(([, m]) => m.permissions.filesystem.write.length > 0)).toEqual([]);
    });

    test("the only spawn-time write additions under lazy-mesh are the filesystem dataDir, the Obsidian vaults and a user MCP server's prepared grant", async () => {
      const dir = resolve(REPO_ROOT, "packages/gateway/src/connectors/lazy-mesh");
      const files = (await readdir(dir, { recursive: true })).filter(
        (f) => f.endsWith(".ts") && !/\.(?:test|test-helpers)\.ts$/.test(f),
      );
      const additions: string[] = [];
      let literals = 0;
      // Every `write = …` in the iac runner and the modules split out of it, by file.
      const runnerAssignments: string[] = [];
      for (const f of files) {
        const code = stripComments(await readFile(resolve(dir, f), "utf8"));
        const rel = f.replaceAll("\\", "/");
        if (/^iac-runner(\.ts$|\/)/.test(rel)) {
          for (const m of code.matchAll(/\bwrite = ([^;]*);/g))
            runnerAssignments.push(`${rel}: ${m[1]}`);
        }
        if (rel === "iac-runner/iac-profile.ts") {
          // D2: the iac profiles' write list is built in ONE function from three inputs only: the
          // approved canonical workdir, this run's staging directory and this call's scratch
          // directory. The init (0.21.0) and apply write the workdir alone; D3a's `kube` profile
          // its scratch directory ONLY. Every assignment is pinned below, not by this scan.
          continue;
        }
        // A write list that is not a literal would evade the element scan: refuse it outright.
        expect(code).not.toMatch(/\bwrite:\s*(?!\[)[\w.]/);
        for (const m of code.matchAll(/\bwrite:\s*\[([^\]]*)\]/g)) {
          literals += 1;
          for (const el of (m[1] ?? "").split(",").map((e) => e.trim())) {
            if (el === "" || /^\.\.\.[\w.]*permissions\.filesystem\.write$/.test(el)) continue;
            additions.push(`${f.replaceAll("\\", "/")}: ${el}`);
          }
        }
      }
      expect(runnerAssignments).toEqual(
        [
          "[...wd, ...(req.stagingDir === undefined ? [] : [req.stagingDir])]",
          "[...wd]",
          "[...wd]",
          "req.scratchDir === undefined ? [] : [req.scratchDir]",
          "req.scratchDir === undefined ? [] : [req.scratchDir]",
        ].map((value) => `iac-runner/iac-profile.ts: ${value}`),
      );
      expect(literals).toBeGreaterThanOrEqual(50);
      expect(additions.sort()).toEqual([
        "connector-spawns/obsidian.ts: ...writePaths",
        "mesh.ts: paths.dataDir",
        // AD5b: the ONE builder of a user MCP write grant. `grant.dirs` exists only on a
        // `PreparedUserMcpWriteGrant`, which only `prepareUserMcpWriteGrant` constructs.
        "user-mcp-write-grant.ts: ...grant.dirs",
        "user-mcp-write-grant.ts: ...parts.write",
      ]);
      // The user MCP spawn manifest takes its write list from those parts and nowhere else.
      const userMcp = stripComments(await readFile(resolve(dir, "user-mcp.ts"), "utf8"));
      expect(userMcp).toMatch(
        /const \{ read: readPaths, write, \.\.\.declared \} = userMcpWriteManifestParts\(read\.value, prepared\);/,
      );
      expect(userMcp).toMatch(/filesystem: \{ read: readPaths, write \},/);
    });

    test("assemble wires the live approval; the connector RPC wires the restart to the mesh", async () => {
      const meshSrc = "packages/gateway/src/platform/assemble/scheduler-mesh.ts";
      expect(stripComments(await read(meshSrc))).toMatch(
        /obsidianWriteGrantEnabled: \(\) => isObsidianWriteGrantApproved\(db\)/,
      );
      const rpc = stripComments(await read("packages/gateway/src/ipc/connector-rpc.ts"));
      expect(rpc).toMatch(/onObsidianGrantChanged: \(\) => connectorMesh\.restartObsidian\(\)/);
      const handler = stripComments(
        await read("packages/gateway/src/ipc/connector-rpc-handlers/model-writes.ts"),
      );
      expect(handler.match(/await deps\.onObsidianGrantChanged\?\.\(\)/g) ?? []).toHaveLength(2);
      const store = stripComments(
        await read("packages/gateway/src/connectors/connector-writes/enablement-store.ts"),
      );
      expect(store).toMatch(
        /getModelWriteEnablement\(db, "obsidian"\)\?\.approvedToolIds\.has\(OBSIDIAN_APPEND_TOOL_ID\) === true/,
      );
    });

    test("the sandbox wrapper refuses a pre-canonicalised write path that changed, BEFORE the runner", async () => {
      const w = stripComments(
        await read("packages/gateway/src/platform/sandbox/sandbox-wrapper.ts"),
      );
      const check = w.indexOf("canonicalWriteDrift(policy, canonicalPath)");
      expect(check).toBeGreaterThan(0);
      expect(check).toBeLessThan(w.indexOf("createSandboxRunner("));
      expect(w.slice(check, check + 200)).toMatch(/if \(drifted !== undefined\) \{\s*fatal\(/);
    });

    // Phase 28 AD5b-1: the mechanism for a declared write DIRECTORY, with no producer yet.
    test("a declared write directory is checked by the wrapper BEFORE the runner, and nothing in production declares one", async () => {
      const w = stripComments(
        await read("packages/gateway/src/platform/sandbox/sandbox-wrapper.ts"),
      );
      const check = w.indexOf("writeDirGrantRefusal(policy)");
      expect(check).toBeGreaterThan(w.indexOf("writeFileDrift(policy,"));
      expect(check).toBeLessThan(w.indexOf("createSandboxRunner("));
      expect(w.slice(check, check + 120)).toMatch(
        /if \(badDir !== undefined\) \{\s*fatal\(badDir\);/,
      );
      // The one function checks the kind first and the tree second, and only `clean` passes.
      const g = stripComments(
        await read("packages/gateway/src/platform/sandbox/write-grant-check.ts"),
      );
      expect(g.indexOf("writeDirDrift(policy,")).toBeGreaterThan(0);
      expect(g.indexOf("writeDirDrift(policy,")).toBeLessThan(g.indexOf("scan(dir)"));
      expect(g).toMatch(/if \(verdict !== "clean"\) \{\s*return `refusing to spawn:/);
      // Every runner refuses a declared write path that no longer canonicalises to itself.
      const linux = stripComments(await read("packages/gateway/src/platform/sandbox/linux.ts"));
      expect(linux).toMatch(/assertDeclaredWriteGrantsUnchanged\(opts\.policy\);/);
      const canon = stripComments(
        await read("packages/gateway/src/platform/sandbox/canonical-path.ts"),
      );
      expect(canon).toMatch(/assertDeclaredWriteGrantsUnchanged\(policy, canonical\);\s*return \{/);
      // The spawn manifest takes its write list ONLY from the prepared grant, never from the row
      // (static D10 `user-write` holds the list of files that may name the declaration).
      const userMcp = stripComments(
        await read("packages/gateway/src/connectors/lazy-mesh/user-mcp.ts"),
      );
      expect(userMcp).toMatch(/userMcpWriteManifestParts\(read\.value, prepared\)/);
      expect(userMcp).not.toContain("write_paths_json");
      expect(userMcp).not.toContain("canonicalWriteDirs");
      // The Windows helper refuses a declared directory that is not a real one, then grants it
      // inheritably with no DELETE right.
      const helper = await read("packages/gateway/src-native/sandbox-helper-win32/main.c");
      expect(helper).toMatch(/rc = require_real_directory\(o->write_dirs\[k\]\);/);
      expect(helper).toMatch(
        /grant_path\(o->write_dirs\[k\], sid,\s*FILE_GENERIC_READ \| FILE_GENERIC_EXECUTE \| FILE_GENERIC_WRITE,\s*SUB_CONTAINERS_AND_OBJECTS_INHERIT\)/,
      );
      // No delete right is OR-ed into any grant (the names appear in comments only).
      expect(helper).not.toMatch(/\|\s*(?:DELETE|FILE_DELETE_CHILD)\b/);
    });

    test("the Windows revoke before a grant is the fail-closed one, never the best-effort release", async () => {
      const mesh = stripComments(await read(`${MESH}obsidian-layer.ts`));
      expect(mesh).toMatch(
        /appContainerGrantRevokerFor\(platform, manifestForFirstParty\("obsidian"\)\.id\)/,
      );
      // Declared file: `file-write-data` on a literal on macOS, a non-inheritable ACE on Windows.
      const darwin = stripComments(await read("packages/gateway/src/platform/sandbox/darwin.ts"));
      expect(darwin).toMatch(/\.map\(\(p\) => `\(allow file-write-data \(literal "\$\{p\}"\)\)`\)/);
      expect(darwin).toMatch(/writeFiles: writeFilesOf\(policy\)/);
      // The declared kind comes from the shared `declaredWriteFiles` (both runners), which refuses
      // a declared file missing from the final write list instead of falling back.
      expect(darwin).toMatch(/return declaredWriteFiles\(policy\);/);
      expect(darwin).not.toMatch(/lstatSync|statSync/);
      const canon = stripComments(
        await read("packages/gateway/src/platform/sandbox/canonical-path.ts"),
      );
      expect(canon).toMatch(/export function declaredWriteFiles\(/);
      expect(canon).toMatch(/policy\.canonicalWriteFiles \?\? \[\]/);
      const helper = await read("packages/gateway/src-native/sandbox-helper-win32/main.c");
      // The kind is DECLARED, never probed: win32-argv passes --grant-write-file for each
      // canonicalWriteFiles entry; the helper refuses one that is not a regular file and grants
      // it with NO_INHERITANCE.
      const argv = stripComments(await read("packages/gateway/src/platform/sandbox/win32-argv.ts"));
      expect(argv).toMatch(/const files = declaredWriteFiles\(policy\);/);
      expect(argv).toMatch(/files\.has\(p\) \? "--grant-write-file" : "--grant-write"/);
      expect(helper).toMatch(/rc = require_regular_file\(o->write_files\[k\]\);/);
      expect(helper).toMatch(/grant_path\(o->write_files\[k\], sid,[\s\S]{0,120}NO_INHERITANCE\)/);
      expect(helper).not.toMatch(/inheritance_for/);
      const wrapper = stripComments(
        await read("packages/gateway/src/platform/sandbox/sandbox-wrapper.ts"),
      );
      expect(wrapper.indexOf("writeFileDrift(policy,")).toBeGreaterThan(0);
      expect(wrapper.indexOf("writeFileDrift(policy,")).toBeLessThan(
        wrapper.indexOf("createSandboxRunner("),
      );
      // The pre-spawn hook awaits the revoke-then-record step; the ledger is saved only AFTER the
      // revoke resolved (an entry leaves the ledger only once revoked), and before the spawn.
      expect(mesh).toMatch(/await this\.revokeObsidianGrants\(plan\.writePaths\);/);
      const step = mesh.slice(mesh.indexOf("private async revokeObsidianGrants("));
      expect(step.indexOf("await this.obsidianRevoker.revoke(")).toBeGreaterThan(0);
      expect(step.indexOf("await this.obsidianRevoker.revoke(")).toBeLessThan(
        step.indexOf("this.obsidianLedger.save(next)"),
      );
      // The restart detaches without waiting on the drain, then revokes in the same serial step.
      const restart = mesh.slice(mesh.indexOf("async restartObsidian()"));
      expect(restart).toMatch(
        /void this\.detachLazyClient\(LAZY_MESH\.obsidian\);\s*if \(this\.obsidianRevoker\.active\) await this\.revokeObsidianGrants\(\[\]\);/,
      );
      expect(mesh).not.toMatch(/releaseGrantsFor/);
      const revoke = stripComments(
        await read("packages/gateway/src/platform/sandbox/win32-grant-revoke.ts"),
      );
      expect(revoke).toMatch(/buildRevokeGrantsArgv\(policy, \{ cwd: first \}\)/);
      expect(revoke).toMatch(/if \(code !== 0\) \{\s*throw new Error\(/);
      expect(revoke).not.toMatch(/releaseGrantsFor|catch \{/);
    });

    test("behavioural: a Windows revoke that fails refuses the Obsidian spawn", async () => {
      const { mkdirSync, mkdtempSync, realpathSync, rmSync } = await import("node:fs");
      const { LazyConnectorMesh } = await import("../connectors/lazy-mesh/mesh.ts");
      const { LAZY_MESH } = await import("../connectors/lazy-mesh/keys.ts");
      const { createMockVault } = await import("../vault/mock.ts");
      const base = realpathSync.native(mkdtempSync(join(tmpdir(), "nimbus-i15-obs-")));
      try {
        const root = join(base, "notes");
        mkdirSync(join(root, "v", ".obsidian"), { recursive: true });
        const n = (p: string) => join(base, "nimbus", p);
        const m = new LazyConnectorMesh(
          {
            runtimeDir: n("data"),
            baseConfigDir: n("config"),
            profile: { name: "default", separate: false, source: "default" as const },
            configDir: n("config"),
            dataDir: n("data"),
            logDir: n("log"),
            socketPath: n("sock"),
            extensionsDir: n("ext"),
            tempDir: n("tmp"),
            sandboxDir: n("sandbox"),
          },
          createMockVault(),
          {
            obsidianVaultPaths: [root],
            obsidianWriteGrantEnabled: () => true,
            obsidianGrantRevoker: {
              active: true,
              revoke: () => Promise.reject(new Error("helper exit 1")),
            },
          },
        );
        await m.ensureObsidianRunning();
        const slots = (m as unknown as { lazySlots: Map<string, { client: unknown }> }).lazySlots;
        expect(slots.get(LAZY_MESH.obsidian)?.client).toBeUndefined();
        await m.disconnect();
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    });
  });
});
