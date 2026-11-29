import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { captureOutput } from "../../test/helpers/cli-output.ts";
import { readRegisteredRoots, removeRegisteredRoot, runIndexRoots } from "./index-roots.ts";

const out = captureOutput();
let dir: string;
let repo: string;

beforeEach(() => {
  out.reset();
  dir = mkdtempSync(join(tmpdir(), "nimbus-idx-roots-"));
  repo = join(dir, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const file = (): string => join(dir, "registered-roots.json");

describe("nimbus index list / remove (P2-07)", () => {
  it("list says so when nothing is registered", () => {
    runIndexRoots("list", [], dir);
    expect(out.stdout).toContain("No registered roots");
  });

  it("list prints each registered root, and --json prints the array", () => {
    writeFileSync(file(), JSON.stringify([repo]), "utf8");
    runIndexRoots("list", [], dir);
    expect(out.stdout).toContain(repo);
    out.reset();
    runIndexRoots("list", ["--json"], dir);
    expect(JSON.parse(out.stdout)).toEqual({ roots: [repo] });
  });

  it("remove drops exactly the named root, keeps the rest, and says when it takes effect", () => {
    const other = join(dir, "other");
    writeFileSync(file(), JSON.stringify([repo, other]), "utf8");
    runIndexRoots("remove", [repo], dir);
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual([other]);
    expect(out.stdout).toContain("Removed registered root");
    expect(out.stdout).toContain("next time the gateway starts");
  });

  it("a root whose folder was deleted is still removable", () => {
    const gone = join(dir, "gone-repo");
    writeFileSync(file(), JSON.stringify([gone]), "utf8");
    expect(removeRegisteredRoot(dir, gone)).toEqual([gone]);
    expect(readRegisteredRoots(dir)).toEqual([]);
  });

  it("remove of an unregistered path fails and leaves the file untouched", () => {
    const body = `${JSON.stringify([repo])}\n`;
    writeFileSync(file(), body, "utf8");
    expect(() => runIndexRoots("remove", [join(dir, "nope")], dir)).toThrow(/No registered root/);
    expect(readFileSync(file(), "utf8")).toBe(body);
  });

  it("remove needs a path", () => {
    expect(() => runIndexRoots("remove", [], dir)).toThrow(/Usage: nimbus index remove <path>/);
  });
});
