/** What the owner's file looks like when writing a decoy into it, or out of it, fails part way. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HoneytokenFileError,
  removeDecoyLines,
  resolvePlantFile,
  runGitExitCode,
  writeDecoyLines,
} from "./plant-file.ts";

const DECOY = { part: "github_token", name: "API_TOKEN", value: "decoy-value-1234567890" } as const;
const ORIGINAL = "PORT=1\nNAME=x\n";

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "nimbus-plant-file-")));
  file = join(dir, ".env.local");
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A disk that takes `taken` bytes of the next write and nothing after that. */
function fullDisk(taken: number): { restore: () => void } {
  const real = fs.writeSync;
  let calls = 0;
  const spy = spyOn(fs, "writeSync").mockImplementation(((
    fd: number,
    bytes: Uint8Array,
    offset: number,
    _length: number,
    position: number,
  ) => {
    calls += 1;
    return calls === 1 ? real(fd, bytes, offset, taken, position) : 0;
  }) as typeof fs.writeSync);
  return { restore: () => spy.mockRestore() };
}

describe("a write that does not finish", () => {
  test("planting leaves no half a decoy behind", () => {
    fs.writeFileSync(file, ORIGINAL);
    const disk = fullDisk(7);
    try {
      expect(() => writeDecoyLines(file, [DECOY])).toThrow("nothing more could be written");
    } finally {
      disk.restore();
    }
    expect(fs.readFileSync(file, "utf8")).toBe(ORIGINAL);
  });

  test("removing names a copy that holds the whole new content", () => {
    fs.writeFileSync(file, `${ORIGINAL}${DECOY.name}=${DECOY.value}\n`);
    const copyDir = join(dir, "copies");
    fs.mkdirSync(copyDir);
    const disk = fullDisk(3);
    let thrown: unknown;
    try {
      removeDecoyLines(file, [DECOY.name], (v) => v === DECOY.value, copyDir);
    } catch (e) {
      thrown = e;
    } finally {
      disk.restore();
    }
    const [copy, ...rest] = fs.readdirSync(copyDir);
    expect(rest).toEqual([]);
    const path = join(copyDir, copy ?? "missing");
    expect(thrown).toBeInstanceOf(HoneytokenFileError);
    expect((thrown as Error).message).toContain(`its new content is in ${path}`);
    expect((thrown as Error).message).not.toContain(DECOY.value);
    expect((thrown as Error).message).not.toContain(ORIGINAL.trim());
    expect(fs.readFileSync(path, "utf8")).toBe(ORIGINAL);
  });
});

describe("a git that cannot be run", () => {
  test("counts as not ignored, so nothing is planted in a repository", async () => {
    fs.mkdirSync(join(dir, ".git"));
    // A NUL byte cannot be passed to a process, so the spawn itself fails.
    expect(await runGitExitCode(dir, ["\0"])).toBe(-1);
    await expect(resolvePlantFile(file, async () => -1)).rejects.toThrow("git does not ignore");
  });
});
