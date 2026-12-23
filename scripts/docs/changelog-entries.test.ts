import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { load as loadYaml } from "js-yaml";

import {
  CHANGELOG,
  collectEntries,
  ENTRIES_DIR,
  entryProblems,
  readEntries,
} from "./changelog-entries.ts";

const REPO = join(import.meta.dir, "..", "..");
const OLD =
  "# Log\n\n## Post-Phase-6 deliveries\n\n- **2026-12-01: old.**\n  More.\n\n## Phase 6\n";
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nimbus-changelog-"));
  mkdirSync(join(root, ENTRIES_DIR), { recursive: true });
  writeFileSync(join(root, ENTRIES_DIR, "README.md"), "# How\n");
  writeFileSync(join(root, CHANGELOG), OLD);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const add = (name: string, text: string): void =>
  writeFileSync(join(root, ENTRIES_DIR, name), text);
const log = (): string => readFileSync(join(root, CHANGELOG), "utf8");

describe("an entry file", () => {
  const name = "2026-12-23-some-topic.md";
  test("is one dated bullet with its lines indented", () => {
    expect(
      entryProblems(name, "- **2026-12-23: a.**\n  What `[x](./y)`: [z](https://z.test).\n"),
    ).toEqual([]);
    expect(entryProblems(name, "- **2026-12-23: a.**\r\n  b\r\n")).toEqual([]);
  });
  test("is refused when collecting it would go wrong", () => {
    for (const bad of ["Topic.md", "2026-12-23.md", "2026-12-23-Topic.md", "2026-12-23-a.txt"]) {
      expect(entryProblems(bad, "- **2026-12-23: a.**\n")).toHaveLength(1);
    }
    const why = (text: string): string => entryProblems(name, text).join("; ");
    expect(why("- **2026-12-22: a.**\n")).toContain("does not start with");
    expect(why("")).toContain("does not start with");
    expect(why("- **2026-12-23: a.**")).toContain("newline");
    expect(why("- **2026-12-23: a.**\n\n  b\n")).toContain("two spaces");
    expect(why("- **2026-12-23: a.**\n- **2026-12-23: b.**\n")).toContain("two spaces");
    expect(why("- **2026-12-23: a.**\n<<<<<<< HEAD\n")).toContain("two spaces");
    expect(why("- **2026-12-23: [a](./a.md).**\n")).toContain("relative link");
  });
});

describe("collecting", () => {
  test("puts every entry above the old ones, newest first, and removes the files", () => {
    add("2026-12-22-b.md", "- **2026-12-22: b.**\n");
    add("2026-12-23-z.md", "- **2026-12-23: z.**\r\n  Z.\r\n");
    add("2026-12-23-a.md", "- **2026-12-23: a.**\n");
    expect(collectEntries(root)).toEqual(
      ["2026-12-23-a", "2026-12-23-z", "2026-12-22-b"].map((n) => `${ENTRIES_DIR}/${n}.md`),
    );
    const added = "- **2026-12-23: a.**\n- **2026-12-23: z.**\n  Z.\n- **2026-12-22: b.**\n";
    expect(log()).toBe(OLD.replace("- **2026-12-01", `${added}- **2026-12-01`));
    expect(readdirSync(join(root, ENTRIES_DIR))).toEqual(["README.md"]);
    expect(collectEntries(root)).toEqual([]);
  });

  test("writes nothing when an entry or the changelog is not as expected", () => {
    add("2026-12-23-a.md", "- **2026-12-23: a.**\n");
    mkdirSync(join(root, ENTRIES_DIR, "more"));
    expect(() => collectEntries(root)).toThrow(/more is not a file/);
    expect(log()).toBe(OLD);
    rmSync(join(root, ENTRIES_DIR, "more"), { recursive: true });
    for (const text of ["# Log\n", `${OLD}\n${OLD}`]) {
      writeFileSync(join(root, CHANGELOG), text);
      expect(() => collectEntries(root)).toThrow(/exactly one/);
      expect(log()).toBe(text);
    }
    expect(readEntries(root).names).toEqual(["2026-12-23-a.md"]);
  });

  test("works on this repository's own changelog", () => {
    writeFileSync(join(root, CHANGELOG), readFileSync(join(REPO, CHANGELOG)));
    add("2026-12-23-a.md", "- **2026-12-23: a.**\n");
    expect(collectEntries(root)).toHaveLength(1);
    expect(log()).toContain("## Post-Phase-6 deliveries\n\n- **2026-12-23: a.**\n- **20");
  });
});

describe("the workflows", () => {
  const read = (name: string): string =>
    readFileSync(join(REPO, ".github", "workflows", name), "utf8");
  interface Step {
    readonly name?: string;
    readonly run?: string;
  }
  const doc = loadYaml(read("collect-changelog.yml")) as { jobs: { collect: { steps: Step[] } } };
  const { steps } = doc.jobs.collect;

  test("an earlier PR is closed before main is read, and the branch starts at that commit", () => {
    const at = (name: string): number => steps.findIndex((s) => s.name === name);
    expect(at("Close an earlier run's PR")).toBeGreaterThan(-1);
    expect(at("Close an earlier run's PR")).toBeLessThan(at("Checkout main"));
    const run = steps.at(-1)?.run ?? "";
    expect(run).toContain('sha="$(git rev-parse HEAD)"');
    expect(run).toContain("GITHUB_RUN_ATTEMPT");
  });

  test("entries are checked in the job that documentation-only PRs run too", () => {
    expect(read("_structure.yml")).toContain("bun run audit:changelog");
  });
});
