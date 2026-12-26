import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  cliWriteTargetPath,
  PROFILE_NAME_RE,
  readCliProfile,
  readProfileMarker,
  resolveCliActiveProfile,
  resolveCliActiveProfileWithSource,
  tryReadProfileMarker,
  usableCliProfile,
} from "./active-profile.ts";

describe("cli active profile", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nimbus-cli-profile-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const noEnv = (): undefined => undefined;
  const writeTarget = (env: (k: string) => string | undefined) =>
    cliWriteTargetPath({ configDir: dir, profile: readCliProfile(dir, env) });
  const envWith = (v: string) => (k: string) => (k === "NIMBUS_PROFILE" ? v : undefined);

  it("defaults when nothing is set", () => {
    expect(resolveCliActiveProfile(dir, noEnv)).toBe("default");
    expect(writeTarget(noEnv)).toBe(join(dir, "nimbus.toml"));
  });

  it("reports where the profile came from", () => {
    expect(resolveCliActiveProfileWithSource(dir, noEnv)).toEqual({
      name: "default",
      source: "default",
    });
    writeFileSync(join(dir, ".nimbus-profile"), "home\n");
    expect(resolveCliActiveProfileWithSource(dir, noEnv)).toEqual({
      name: "home",
      source: "marker",
    });
    expect(resolveCliActiveProfileWithSource(dir, envWith("work"))).toEqual({
      name: "work",
      source: "env",
    });
  });

  it("env wins over the marker", () => {
    writeFileSync(join(dir, ".nimbus-profile"), "home\n");
    expect(resolveCliActiveProfile(dir, envWith("work"))).toBe("work");
  });

  it("uses the trimmed marker, even for a missing profile file", () => {
    writeFileSync(join(dir, ".nimbus-profile"), "  work \n");
    expect(resolveCliActiveProfile(dir, noEnv)).toBe("work");
    expect(writeTarget(noEnv)).toBe(join(dir, "nimbus.work.toml"));
  });

  it("treats a blank env and a default marker as default", () => {
    writeFileSync(join(dir, ".nimbus-profile"), "default");
    expect(resolveCliActiveProfile(dir, envWith("  "))).toBe("default");
  });

  it("rejects an invalid name, naming it", () => {
    expect(() => resolveCliActiveProfile(dir, envWith("../evil"))).toThrow(/evil/);
    expect(PROFILE_NAME_RE.test("a".repeat(33))).toBe(false);
    expect(PROFILE_NAME_RE.test("Work_1-b")).toBe(true);
  });

  it("an unreadable marker throws naming the file; the display read treats it as absent", () => {
    const marker = join(dir, ".nimbus-profile");
    mkdirSync(marker);
    expect(() => readProfileMarker(dir)).toThrow(`could not read the profile marker ${marker}`);
    expect(() => resolveCliActiveProfile(dir, noEnv)).toThrow(marker);
    expect(resolveCliActiveProfile(dir, envWith("work"))).toBe("work");
    expect(tryReadProfileMarker(dir)).toBeUndefined();
  });
});

describe("readCliProfile", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nimbus-cli-profile-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps a refusal for the command that uses the name, and never says default", () => {
    writeFileSync(join(dir, ".nimbus-profile"), "bad name");
    const read = readCliProfile(dir, () => undefined);
    expect(read).toMatchObject({ name: "", separate: false, source: "marker" });
    expect(() => usableCliProfile(read)).toThrow(/Invalid profile name "bad name"/);
    expect(() => cliWriteTargetPath({ configDir: dir, profile: read })).toThrow(/bad name/);
  });

  it("says a refused name came from the variable when it did", () => {
    const read = readCliProfile(dir, () => "../evil");
    expect(read.source).toBe("env");
    expect(read.problem).toContain("NIMBUS_PROFILE");
  });

  it("hands a usable profile through", () => {
    const read = readCliProfile(dir, () => "work");
    expect(usableCliProfile(read)).toEqual({ name: "work", separate: false, source: "env" });
  });
});
