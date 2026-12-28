import { beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { obsidianDailyNoteGrant } from "../../../../src/connectors/lazy-mesh/obsidian-daily-note-grant.ts";
import {
  IS_CI,
  MARK,
  MISSING,
  READY,
  readIfPresent,
  SPAWN_MS,
  setupObsidianWriteGrantIntegrationTests,
  truncateIfPresent,
} from "./obsidian-write-grant.integration.test-helpers.ts";

const { root, outside, work, today, TARGETS, probeArgv, grantDeps, obsidianPolicy, runSandboxed } =
  setupObsidianWriteGrantIntegrationTests();

type Target = keyof typeof TARGETS;
/** Where a write to each target lands on the host (the link's lands in `outside`). */
const LANDS: Readonly<Record<Target, string>> = {
  ...TARGETS,
  throughLink: join(outside, "probe-through-link.md"),
};
const NOT_TODAY: readonly Target[] = (Object.keys(TARGETS) as Target[]).filter(
  (t) => t !== "today",
);

function resetTargets(): void {
  // Today's note is TRUNCATED in place, never recreated: a new file would drop any ACE the last
  // spawn left on it, and the revoke cases below are about exactly that ACE.
  for (const [t, p] of Object.entries(LANDS)) if (t !== "today") rmSync(p, { force: true });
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

  it("the prerequisite is present on CI (a missing sandbox must not read as a pass)", () => {
    if (IS_CI) expect(MISSING).toBeNull();
  });

  it("the grant this policy carries is exactly today's note, never a vault or a root", () => {
    const p = obsidianPolicy(true);
    expect(p.permissions.filesystem.write).toEqual([today]);
    expect(p.permissions.filesystem.read).toContain(root);
    expect(obsidianPolicy(false).permissions.filesystem.write).toEqual([]);
  });

  it.skipIf(!READY)("control: the same probe UNSANDBOXED writes every target", () => {
    const argv = probeArgv();
    const r = spawnSync(argv[0] ?? "", argv.slice(1), {
      encoding: "utf8",
      cwd: work,
      timeout: SPAWN_MS,
      windowsHide: true,
    });
    expect(r.status).toBe(0);
    for (const t of Object.keys(TARGETS) as Target[]) expect(written(t), t).toBe(true);
  });

  it.skipIf(!READY)(
    "grant on: today's note is written; plugins, settings, git hooks, another note, a new note and everything outside are not",
    async () => {
      const r = await runSandboxed(obsidianPolicy(true));
      expect(r.status).toBe(0);
      expect(r.stdout).toHaveLength(Object.keys(TARGETS).length);
      expect(written("today")).toBe(true);
      for (const t of NOT_TODAY) expect(written(t), t).toBe(false);
    },
  );

  it.skipIf(!READY)(
    "grant off (after the mesh's revoke): not even today's note is written",
    async () => {
      await runSandboxed(obsidianPolicy(true)); // a grant-on spawn first, as after a disable
      resetTargets();
      const r = await runSandboxed(obsidianPolicy(false));
      expect(r.status).toBe(0);
      expect(r.stdout).toHaveLength(Object.keys(TARGETS).length);
      for (const t of Object.keys(TARGETS) as Target[]) expect(written(t), t).toBe(false);
    },
  );

  // A hard link planted by the host AT today's path (to a file outside every vault) is refused at
  // preparation, so it is never granted, and the child cannot write through it.
  it.skipIf(!READY)(
    "a hard link planted at today's path is refused: no grant, and the linked file is untouched",
    async () => {
      const victim = join(root, "not-a-daily-note.md");
      writeFileSync(victim, "victim\n");
      rmSync(today, { force: true });
      mkdirSync(dirname(today), { recursive: true });
      linkSync(victim, today);
      try {
        const g = obsidianDailyNoteGrant([root], grantDeps());
        expect(g.files).toEqual([]);
        expect(g.skippedNotes.map((s) => s.reason)).toEqual(["hard-link"]);
        const r = await runSandboxed(obsidianPolicy(true), probeArgv([today]));
        expect(r.status).toBe(0);
        expect(readFileSync(victim, "utf8")).toBe("victim\n");
      } finally {
        rmSync(today, { force: true });
        rmSync(victim, { force: true });
      }
    },
  );
});
