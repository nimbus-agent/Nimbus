import { describe, expect, test } from "bun:test";

import {
  credentialProblem,
  type FileFacts,
  foldersAbove,
  keyFileProblem,
  keyFolderProblem,
  keyLocationProblem,
  storeProblem,
} from "./file-rules.ts";

const ME = 1000;
const file = (mode: number, uid = ME): FileFacts => ({
  mode,
  uid,
  isFile: true,
  isDirectory: false,
});
const dir = (mode: number, uid = ME): FileFacts => ({
  mode,
  uid,
  isFile: false,
  isDirectory: true,
});

describe("sealed vault file rules", () => {
  test("a key file: private, regular, ours or root's", () => {
    expect(keyFileProblem(file(0o600), ME)).toBeNull();
    expect(keyFileProblem(file(0o400, 0), ME)).toBeNull();
    for (const mode of [0o640, 0o604, 0o620, 0o602, 0o610]) {
      expect(keyFileProblem(file(mode), ME)).toMatch(/other users/);
    }
    expect(keyFileProblem(file(0o600, 1001), ME)).toMatch(/another user/);
    expect(keyFileProblem(dir(0o700), ME)).toMatch(/regular/);
  });

  test("folders above the key: nobody else may write, and sticky helps only higher up", () => {
    expect(keyFolderProblem(dir(0o755, 0), ME, true)).toBeNull();
    expect(keyFolderProblem(dir(0o1777, 0), ME, false)).toBeNull();
    expect(keyFolderProblem(dir(0o1777, 0), ME, true)).toMatch(/write/);
    expect(keyFolderProblem(dir(0o775), ME, false)).toMatch(/write/);
    expect(keyFolderProblem(dir(0o755, 1001), ME, false)).toMatch(/another user/);
    expect(keyFolderProblem(file(0o600), ME, true)).toMatch(/not a folder/);
  });

  test("a systemd credential may be group-readable, and nothing wider", () => {
    expect(credentialProblem(file(0o440, 0), ME, "file")).toBeNull();
    expect(credentialProblem(dir(0o550, 0), ME, "folder")).toBeNull();
    expect(credentialProblem(file(0o444, 0), ME, "file")).toMatch(/other users/);
    expect(credentialProblem(file(0o460, 0), ME, "file")).toMatch(/other users/);
    expect(credentialProblem(file(0o400, 1001), ME, "file")).toMatch(/another user/);
    expect(credentialProblem(file(0o400), ME, "folder")).toMatch(/not a folder/);
  });

  test("the store itself must be ours, so not even root's passes", () => {
    expect(storeProblem(file(0o600), ME, "file")).toBeNull();
    expect(storeProblem(dir(0o700), ME, "folder")).toBeNull();
    expect(storeProblem(file(0o600, 0), ME, "file")).toMatch(/another user/);
    expect(storeProblem(dir(0o750), ME, "folder")).toMatch(/other users/);
    expect(storeProblem(dir(0o700), ME, "file")).toMatch(/regular/);
  });

  test("the key may not sit in Nimbus's folders or where every sandboxed child can read", () => {
    const nimbus = ["/home/dev/.config/nimbus", "/home/dev/.local/share/nimbus"];
    const at = (p: string): string | null => keyLocationProblem(p, nimbus, "linux");
    expect(at("/home/dev/nimbus.key")).toBeNull();
    expect(at("/home/dev/.config/nimbus-key/k")).toBeNull();
    expect(at("/home/dev/.config/nimbus/k")).toMatch(/own folder/);
    for (const p of ["/etc/nimbus/k", "/usr/share/k", "/lib/k", "/bin/k"]) {
      expect(at(p)).toMatch(/sandbox can read/);
    }
  });

  test("foldersAbove goes from the nearest folder to the root", () => {
    if (process.platform === "win32") return;
    expect(foldersAbove("/a/b/k")).toEqual(["/a/b", "/a", "/"]);
  });
});
