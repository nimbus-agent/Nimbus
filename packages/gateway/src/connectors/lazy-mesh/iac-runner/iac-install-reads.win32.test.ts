// A Terraform installed per user on Windows (WinGet, Scoop, a hand-copied exe) must run inside the
// AppContainer: the child is granted read on the binary FILE, never its folder, and finds it by name.
import { describe, expect, test } from "bun:test";
import { installReads, isSystemOwnedDir, withBinaryOnPath } from "./iac-install-reads.ts";

const env = {
  homeDir: "C:\\Users\\me",
  tmpDir: "C:\\Users\\me\\AppData\\Local\\Temp",
  protectedRoots: ["C:\\Users\\me\\AppData\\Roaming\\Nimbus"],
};
const WINGET =
  "C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Hashicorp.Terraform_x\\terraform.exe";

describe("Windows install reads", () => {
  test("a per-user terraform gets a read grant on the file only", () => {
    expect(installReads(WINGET, "win32", "terraform", env)).toEqual([WINGET]);
    expect(
      installReads("C:\\Users\\me\\Downloads\\terraform.exe", "win32", "terraform", env),
    ).toEqual(["C:\\Users\\me\\Downloads\\terraform.exe"]);
  });

  test("a per-user aws or kubectl also gets the file only, never its folder", () => {
    const aws = "D:\\tools\\aws-cli\\v2\\dist\\aws.exe";
    expect(installReads(aws, "win32", "aws", env)).toEqual([aws]);
    const kubectl = "C:\\Users\\me\\scoop\\apps\\kubectl\\current\\kubectl.exe";
    expect(installReads(kubectl, "win32", "kubectl", env)).toEqual([kubectl]);
  });

  test.each([
    "C:\\Program Files\\Amazon\\AWSCLIV2\\aws.exe",
    "C:\\Program Files (x86)\\tools\\terraform.exe",
    "c:\\windows\\system32\\terraform.exe",
    "D:\\PROGRAM FILES\\Terraform\\terraform.exe",
    "C:\\ProgramData\\chocolatey\\lib\\terraform\\tools\\terraform.exe",
  ])("a binary under a system folder (%s) gets no grant", (bin) => {
    expect(installReads(bin, "win32", "terraform", env)).toEqual([]);
  });

  test("system-owned folders on Windows", () => {
    expect(isSystemOwnedDir("C:\\Program Files\\Terraform", "win32")).toBe(true);
    expect(isSystemOwnedDir("C:\\Windows", "win32")).toBe(true);
    expect(isSystemOwnedDir("C:\\Program FilesX\\tf", "win32")).toBe(false);
    expect(isSystemOwnedDir("C:\\Users\\me\\bin", "win32")).toBe(false);
    expect(isSystemOwnedDir("\\\\server\\share\\Program Files", "win32")).toBe(false);
  });
});

describe("withBinaryOnPath", () => {
  const profile: { manifest: { id: string }; env: Record<string, string> } = {
    manifest: { id: "x" },
    env: { TF_INPUT: "0" },
  };

  test("on Windows the binary's real folder goes first on the child's PATH", () => {
    const out = withBinaryOnPath(profile, WINGET, "win32", "C:\\Windows;C:\\links");
    expect(out.env).toEqual({
      TF_INPUT: "0",
      PATH: "C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Hashicorp.Terraform_x;C:\\Windows;C:\\links",
    });
    expect(out.manifest).toBe(profile.manifest);
    expect(profile.env).toEqual({ TF_INPUT: "0" });
  });

  test("an empty or missing inherited PATH leaves just the folder", () => {
    const dir = "C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Hashicorp.Terraform_x";
    expect(withBinaryOnPath(profile, WINGET, "win32", undefined).env["PATH"]).toBe(dir);
    expect(withBinaryOnPath(profile, WINGET, "win32", "").env["PATH"]).toBe(dir);
  });

  test("POSIX is unchanged", () => {
    expect(withBinaryOnPath(profile, "/opt/tf/terraform", "linux", "/usr/bin")).toBe(profile);
    expect(withBinaryOnPath(profile, "/opt/tf/terraform", "darwin", "/usr/bin")).toBe(profile);
  });
});
