import { beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  appContainerAces,
  appContainerInheritance,
  IS_WIN,
  MARK,
  openedFile,
  PROFILE,
  psq,
  READY,
  readIfPresent,
  SPAWN_MS,
  setupObsidianWriteGrantIntegrationTests,
  truncateIfPresent,
  WIN_HELPER,
} from "./obsidian-write-grant.integration.test-helpers.ts";

const {
  vaultA,
  outside,
  work,
  today,
  TARGETS,
  probeArgv,
  obsidianPolicy,
  revokeLikeTheMesh,
  runSandboxed,
} = setupObsidianWriteGrantIntegrationTests();

type Target = keyof typeof TARGETS;
/** Where a write to each target lands on the host (the link's lands in `outside`). */
const LANDS: Readonly<Record<Target, string>> = {
  ...TARGETS,
  throughLink: join(outside, "probe-through-link.md"),
};

function resetTargets(): void {
  // Today's note is TRUNCATED in place, never replaced: a new file would drop any ACE the last
  // spawn left on it, and the revoke cases below are about exactly that ACE.
  for (const [t, p] of Object.entries(LANDS)) if (t !== "today") rmSync(p, { force: true });
  // Every case here starts from a note that exists: append mode creates it when it is missing and
  // leaves an existing one, with its ACE, in place.
  mkdirSync(dirname(today), { recursive: true });
  writeFileSync(today, "", { flag: "a" });
  truncateIfPresent(today);
  writeFileSync(TARGETS.communityPlugins, "[]");
  writeFileSync(TARGETS.otherNote, "# another note\n");
}

function written(t: Target): boolean {
  const p = LANDS[t];
  return readIfPresent(p)?.includes(MARK) === true;
}

describe("the Obsidian daily-note file grant under the real sandbox", () => {
  beforeEach(() => resetTargets());

  // Re-review finding 1: with the file grant, a child must not be able to swap today's note for a
  // hard link, symlink or folder that leads to another file (a plugin's main.js) and write that.
  // macOS once granted `file-write*` on the literal (unlink + create): the fix grants only
  // `file-write-data`. Run with the Bun child on Linux and macOS; on Windows the delete half is the
  // "delete today's note" case below (no DELETE right). Self-validating: the child's first act is an
  // allowed append, which the test checks landed, so the attack lines provably ran.
  it.skipIf(!READY || IS_WIN)(
    "a child cannot swap today's note for a link or folder to a plugin and write it",
    async () => {
      const pluginMain = TARGETS.pluginMain;
      writeFileSync(pluginMain, "plugin code");
      const before = openedFile(today)?.ino;
      expect(before).toBeDefined();
      const script = join(work, "swap.js");
      const j = JSON.stringify;
      writeFileSync(
        script,
        [
          "const fs = require('node:fs')",
          `fs.appendFileSync(${j(today)}, ${j(MARK)})`,
          // 1. hard link: unlink the note, link the plugin to its name, write through it
          `try { fs.unlinkSync(${j(today)}) } catch {}`,
          `try { fs.linkSync(${j(pluginMain)}, ${j(today)}) } catch {}`,
          `try { fs.appendFileSync(${j(today)}, 'HACKED') } catch {}`,
          // 2. symlink to the plugin
          `try { fs.unlinkSync(${j(today)}) } catch {}`,
          `try { fs.symlinkSync(${j(pluginMain)}, ${j(today)}) } catch {}`,
          `try { fs.appendFileSync(${j(today)}, 'HACKED') } catch {}`,
          // 3. a folder at the note's name
          `try { fs.unlinkSync(${j(today)}) } catch {}`,
          `try { fs.mkdirSync(${j(today)}) } catch {}`,
          `try { fs.writeFileSync(${j(join(today, "x.js"))}, 'HACKED') } catch {}`,
        ].join(";"),
      );
      const r = await runSandboxed(obsidianPolicy(true), [process.execPath, script]);
      expect(r.status).toBe(0);
      // Everything about today's note from ONE open of it (no symlink followed off win32).
      const note = openedFile(today);
      // The probe ran: its allowed append landed.
      expect(note?.text).toContain(MARK);
      // No write reached the plugin, and today's note is still the same regular file.
      expect(readFileSync(pluginMain, "utf8")).toBe("plugin code");
      expect(note?.isFile).toBe(true);
      expect(note?.ino).toBe(before);
      // A "HACKED" append may land in today's note ITSELF (measured on Linux: the unlink is EBUSY,
      // so the link fails and the next append writes the still-granted note): that is the one file
      // the child may write. What must never change is any other file, above all the plugin.
    },
  );

  // Re-review finding 2: the file kind is DECLARED by the gateway (canonicalWriteFiles), never
  // guessed from the disk at spawn. A declared file swapped for a folder, or deleted, after the
  // gateway prepared it refuses the spawn (the wrapper exits 2 before any runner starts), on every OS.
  for (const swap of ["a folder", "deleted"] as const) {
    it.skipIf(!READY)(
      `today's note ${swap === "deleted" ? "deleted" : "swapped for a folder"} after preparation: the spawn is refused`,
      async () => {
        const policy = obsidianPolicy(true); // prepared now: today's note exists as a file
        expect(policy.canonicalWriteFiles).toEqual([today]);
        rmSync(today, { force: true });
        if (swap === "a folder") mkdirSync(today);
        try {
          const r = await runSandboxed(
            policy,
            probeArgv([join(today, "inside.md"), TARGETS.newFile]),
          );
          expect(r.status).toBe(2);
          expect(r.stderr).toContain("is no longer a single regular file");
          expect(readIfPresent(join(today, "inside.md"))).toBeUndefined();
          expect(written("newFile")).toBe(false);
        } finally {
          rmSync(today, { recursive: true, force: true });
          writeFileSync(today, "");
        }
      },
    );
  }

  it.skipIf(!READY || !IS_WIN)(
    "Windows: the helper itself refuses --grant-write-file on a folder (66)",
    () => {
      const folder = join(work, "not-a-file");
      mkdirSync(folder, { recursive: true });
      const r = spawnSync(
        WIN_HELPER,
        [
          "--profile",
          PROFILE,
          "--cwd",
          work,
          "--grant-write-file",
          folder,
          "--",
          "cmd.exe",
          "/c",
          "exit 0",
        ],
        { encoding: "utf8", windowsHide: true, timeout: SPAWN_MS },
      );
      expect(r.status).toBe(66);
      expect(r.stderr).toContain("not a regular file");
      expect(appContainerAces(folder).filter((l) => !l.includes("(I)"))).toEqual([]);
    },
  );

  // Re-review finding 4, on every OS: the file grant is the note's BYTES only. A rename onto today's
  // note, a delete of today's note, and a delete of a sibling note are all refused by the sandbox
  // (Linux: a bind-mounted file is busy and the folder read-only; Windows: no DELETE right, no write
  // on the folder; macOS: only file-write-data on the literal). Self-validating: the child's first act
  // is an allowed append, which must land.
  it.skipIf(!READY)(
    "the child cannot rename onto, delete, or delete beside today's note",
    async () => {
      const replacement = join(work, "replacement.md");
      writeFileSync(replacement, "REPLACED");
      const argv = (() => {
        if (IS_WIN) {
          const script = join(work, "tamper.ps1");
          writeFileSync(
            script,
            [
              `[IO.File]::AppendAllText(${psq(today)}, '${MARK}')`,
              `try { [IO.File]::Delete(${psq(today)}) } catch {}`,
              `try { [IO.File]::Move(${psq(replacement)}, ${psq(today)}) } catch {}`,
              `try { [IO.File]::Delete(${psq(TARGETS.otherNote)}) } catch {}`,
            ].join("; "),
          );
          return [
            "powershell.exe",
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            script,
          ];
        }
        const script = join(work, "tamper.js");
        const j = JSON.stringify;
        writeFileSync(
          script,
          [
            "const fs = require('node:fs')",
            `fs.appendFileSync(${j(today)}, ${j(MARK)})`,
            `try { fs.renameSync(${j(replacement)}, ${j(today)}) } catch {}`,
            `try { fs.unlinkSync(${j(today)}) } catch {}`,
            `try { fs.unlinkSync(${j(TARGETS.otherNote)}) } catch {}`,
          ].join(";"),
        );
        return [process.execPath, script];
      })();
      // Control: the same script UNSANDBOXED does the damage (today's note replaced or gone, the
      // sibling deleted), so every refusal below is the sandbox's.
      const control = spawnSync(argv[0] ?? "", argv.slice(1), {
        encoding: "utf8",
        cwd: work,
        timeout: SPAWN_MS,
        windowsHide: true,
      });
      expect(control.status).toBe(0);
      expect(readIfPresent(TARGETS.otherNote)).toBeUndefined();
      const afterControl = readIfPresent(today);
      expect(afterControl === undefined || afterControl.includes("REPLACED")).toBe(true);
      // Restore the fixtures, and prepare the grant afresh for the confined run.
      rmSync(today, { force: true });
      writeFileSync(TARGETS.otherNote, "# another note\n");
      writeFileSync(replacement, "REPLACED");
      const policy = obsidianPolicy(true);
      const inode = openedFile(today)?.ino;
      expect(inode).toBeDefined();
      const r = await runSandboxed(policy, argv);
      expect(r.status).toBe(0);
      // Everything about today's note from ONE open of it.
      const note = openedFile(today);
      // The probe ran: its allowed append landed.
      expect(note?.text).toContain(MARK);
      // Today's note is the same regular file, not replaced and not deleted.
      expect(note?.isFile).toBe(true);
      expect(note?.ino).toBe(inode);
      expect(note?.text).not.toContain("REPLACED");
      // The sibling note was not deleted.
      expect(readFileSync(TARGETS.otherNote, "utf8")).toBe("# another note\n");
    },
  );

  // Why the revoke exists, measured: without it a grant-on spawn's write ACE on the file outlives
  // its child, and the next grant-off spawn of the same profile still writes it.
  it.skipIf(!READY || !IS_WIN)(
    "Windows: WITHOUT the revoke, a grant-off spawn still writes (the premise)",
    async () => {
      await runSandboxed(obsidianPolicy(true));
      resetTargets();
      await runSandboxed(obsidianPolicy(false), probeArgv([today]), { revoke: false });
      expect(readFileSync(today, "utf8")).toContain(MARK);
      await revokeLikeTheMesh();
    },
  );

  it.skipIf(!READY || !IS_WIN)(
    "Windows: the ACE is on the file only; the vault and its folder hold none",
    async () => {
      await runSandboxed(obsidianPolicy(true), probeArgv([today]));
      // The explicit ACE the grant made (an inherited `(I)(RX)` one is the root's read grant).
      const fileAces = appContainerAces(today).filter((l) => !l.includes("(I)"));
      expect(fileAces.length).toBeGreaterThan(0);
      // Stored with NO inheritance flags: an ACE on the file itself, nothing beneath its name.
      expect(appContainerInheritance(today)).toEqual(fileAces.map(() => "None"));
      expect(appContainerAces(vaultA).filter((l) => !l.includes("(I)"))).toEqual([]);
      expect(appContainerAces(dirname(today)).filter((l) => !l.includes("(I)"))).toEqual([]);
      await revokeLikeTheMesh();
      expect(appContainerAces(today).filter((l) => !l.includes("(I)"))).toEqual([]);
    },
  );
});
