import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Dirent } from "node:fs";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NimbusFilesystemRootToml } from "../../config/filesystem-toml.ts";
import { compareCodeUnits } from "../../security/findings/normalize.ts";
import {
  discoverTrivyRepos,
  TRIVY_MAX_REPOS,
  TRIVY_MAX_REPOS_PER_ROOT,
  trivyRepoUrn,
} from "./trivy-discovery.ts";

let base = "";
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "nimbus-trivy-disc-"));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function root(path: string, exclude: string[] = []): NimbusFilesystemRootToml {
  return {
    path,
    gitAware: true,
    codeIndex: false,
    dependencyGraph: false,
    mediaIndex: false,
    exclude,
  };
}

/** Makes `<base>/<rel>` a repository (a `.git` directory, or a `.git` file as a worktree has). */
function repo(rel: string, asFile = false): string {
  const dir = join(base, rel);
  mkdirSync(dir, { recursive: true });
  if (asFile) writeFileSync(join(dir, ".git"), "gitdir: elsewhere\n");
  else mkdirSync(join(dir, ".git"), { recursive: true });
  return dir;
}

const inputs = (toml: NimbusFilesystemRootToml[], registered: NimbusFilesystemRootToml[] = []) => ({
  toml,
  registered,
});

describe("discoverTrivyRepos", () => {
  test("a root that is a repository is that repository; nothing below it is descended", () => {
    const r = repo("mono");
    repo("mono/packages/inner");
    const d = discoverTrivyRepos(inputs([root(r)]));
    expect(d.repos).toEqual([r]);
    expect(d.truncated).toBeUndefined();
    expect(d.missingRoots).toBe(0);
    expect(d.readErrors).toBe(0);
  });

  test("nested repositories at depth 1 to 3 below a plain root, sorted; a repo inside a repo is not descended", () => {
    const a = repo("ws/a");
    const b = repo("ws/x/b", true);
    const c = repo("ws/x/y/c");
    repo("ws/a/nested");
    repo("ws/x/y/z/too-deep");
    const d = discoverTrivyRepos(inputs([root(join(base, "ws"))]));
    expect(d.repos).toEqual([a, b, c]);
  });

  test("node_modules, vendor, dist, build and the root's exclude are skipped", () => {
    const keep = repo("ws/app");
    for (const skipped of ["node_modules", "vendor", "dist", "build", "secret"]) {
      repo(`ws/${skipped}/r`);
    }
    const d = discoverTrivyRepos(inputs([root(join(base, "ws"), ["secret"])]));
    expect(d.repos).toEqual([keep]);
  });

  test("a symlinked (or junction) directory is not followed", () => {
    const outside = repo("outside/r");
    mkdirSync(join(base, "ws"), { recursive: true });
    const real = repo("ws/real");
    symlinkSync(join(base, "outside"), join(base, "ws", "link"), "junction");
    symlinkSync(outside, join(base, "ws", "linked-repo"), "junction");
    const d = discoverTrivyRepos(inputs([root(join(base, "ws"))]));
    expect(d.repos).toEqual([real]);
  });

  test("the per-root cap applies after the code-unit sort and sets truncated", () => {
    const names = Array.from(
      { length: TRIVY_MAX_REPOS_PER_ROOT + 2 },
      (_, i) => `r${String(i).padStart(3, "0")}`,
    );
    for (const n of [...names].reverse()) repo(`ws/${n}`);
    repo("ws/B-upper");
    const d = discoverTrivyRepos(inputs([root(join(base, "ws"))]));
    expect(d.repos).toHaveLength(TRIVY_MAX_REPOS_PER_ROOT);
    // Code-unit order: "B-upper" sorts before every lower-case name.
    expect(d.repos[0]).toBe(join(base, "ws", "B-upper"));
    expect(d.repos.at(-1)).toBe(join(base, "ws", names[TRIVY_MAX_REPOS_PER_ROOT - 2] as string));
    expect(d.truncated).toBe("repository cap");
  });

  test("the overall cap applies across roots after the sort and sets truncated", () => {
    const rootCount = Math.ceil(TRIVY_MAX_REPOS / TRIVY_MAX_REPOS_PER_ROOT) + 1;
    const roots: NimbusFilesystemRootToml[] = [];
    for (let i = 0; i < rootCount; i += 1) {
      for (let j = 0; j < TRIVY_MAX_REPOS_PER_ROOT; j += 1)
        repo(`w${i}/r${String(j).padStart(2, "0")}`);
      roots.push(root(join(base, `w${i}`)));
    }
    const d = discoverTrivyRepos(inputs(roots.reverse()));
    expect(d.repos).toHaveLength(TRIVY_MAX_REPOS);
    expect([...d.repos].sort()).toEqual([...d.repos]);
    expect(d.repos[0]).toBe(join(base, "w0", "r00"));
    expect(d.truncated).toBe("repository cap");
  });

  test("toml and registered roots are merged and their repos deduplicated", () => {
    const a = repo("ws/a");
    const b = repo("other");
    const d = discoverTrivyRepos(
      inputs([root(join(base, "ws"))], [root(join(base, "ws")), root(b), root(a)]),
    );
    expect(d.repos).toEqual([b, a].sort());
  });

  test("one repository reached through a linked root and its real path is scanned once", () => {
    const a = repo("ws/a");
    symlinkSync(join(base, "ws"), join(base, "ws-link"), "junction");
    const d = discoverTrivyRepos(
      inputs([root(join(base, "ws-link"))], [root(join(base, "ws")), root(a)]),
    );
    expect(d.repos).toHaveLength(1);
    expect(d.resolvedRoots).toBe(3);
  });

  test("on a case-folding volume (NTFS, default APFS) a case-different spelling of the same repository is scanned once", () => {
    const a = repo("ws/a");
    const upper = join(base, "WS", "A");
    // Self-validating on all three OSes: where the file system does not fold case (Linux ext4, a
    // case-sensitive APFS), the upper spelling does not exist and mergeRoots drops it; where it does
    // (Windows, macOS), both spellings reach one folder and one is kept.
    const folds = existsSync(upper);
    const d = discoverTrivyRepos(inputs([root(join(base, "ws"))], [root(upper)]));
    expect(d.repos).toEqual(folds ? [[upper, a].sort(compareCodeUnits)[0] as string] : [a]);
    expect(d.resolvedRoots).toBe(folds ? 2 : 1);
  });

  test("resolved roots and roots that yielded no repository are reported", () => {
    const a = repo("ws/a");
    mkdirSync(join(base, "empty-mount"));
    const d = discoverTrivyRepos(
      inputs([root(join(base, "ws")), root(join(base, "empty-mount")), root(join(base, "gone"))]),
    );
    expect(d.repos).toEqual([a]);
    expect(d.resolvedRoots).toBe(2);
    expect(d.emptyRoots).toEqual([join(base, "empty-mount")]);
  });

  test("a missing configured or registered root is counted (mergeRoots alone would drop it silently)", () => {
    const a = repo("ws/a");
    const d = discoverTrivyRepos(
      inputs([root(join(base, "ws")), root(join(base, "gone"))], [root(join(base, "gone-too"))]),
    );
    expect(d.repos).toEqual([a]);
    expect(d.missingRoots).toBe(2);
  });

  test("a directory that cannot be read is counted as a read error and skipped", () => {
    const a = repo("ws/a");
    repo("ws/locked/r");
    const locked = join(base, "ws", "locked");
    const readDir = (dir: string): Dirent[] => {
      if (dir === locked) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      return readdirSync(dir, { withFileTypes: true });
    };
    const d = discoverTrivyRepos(inputs([root(join(base, "ws"))]), { readDir });
    expect(d.repos).toEqual([a]);
    expect(d.readErrors).toBe(1);
  });

  test("a `.git` probe that fails other than ENOENT/ENOTDIR is a read error, never 'not a repository'", () => {
    const a = repo("ws/a");
    repo("ws/b");
    const blocked = join(base, "ws", "b", ".git");
    const lstat = (path: string) => {
      if (path === blocked) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      return lstatSync(path);
    };
    const d = discoverTrivyRepos(inputs([root(join(base, "ws"))]), { lstat });
    expect(d.repos).toEqual([a]);
    expect(d.readErrors).toBe(1);
    const enotdir = (path: string) => {
      if (path === blocked) throw Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR" });
      return lstatSync(path);
    };
    const clean = discoverTrivyRepos(inputs([root(join(base, "ws"))]), { lstat: enotdir });
    expect(clean.readErrors).toBe(0);
  });

  test("a root that is a file contributes nothing and is not an error", () => {
    writeFileSync(join(base, "file-root"), "x");
    const d = discoverTrivyRepos(inputs([root(join(base, "file-root"))]));
    expect(d.repos).toEqual([]);
    expect(d.readErrors).toBe(0);
    expect(d.missingRoots).toBe(0);
  });

  test("the walk stops at its directory budget and says so", () => {
    for (let i = 0; i < 12; i += 1) mkdirSync(join(base, "ws", `d${i}`, "e"), { recursive: true });
    const d = discoverTrivyRepos(inputs([root(join(base, "ws"))]), { maxWalkedDirs: 5 });
    expect(d.truncated).toBe("directory walk cap");
  });
});

describe("trivyRepoUrn", () => {
  const urlIs = (url: string | null) => () => Promise.resolve(url);

  test("an https remote with a token: the URN only", async () => {
    expect(
      await trivyRepoUrn("/r", urlIs("https://user:PLANT-TOKEN@github.com/acme/pay.git")),
    ).toBe("github:acme/pay");
  });

  test("a GitLab subgroup keeps its groups", async () => {
    expect(await trivyRepoUrn("/r", urlIs("git@gitlab.com:Group/Sub/Proj.git"))).toBe(
      "gitlab:group/sub/proj",
    );
  });

  test("no remote (none, or two without origin) and a non-forge host: null", async () => {
    expect(await trivyRepoUrn("/r", urlIs(null))).toBeNull();
    expect(await trivyRepoUrn("/r", urlIs("https://git.example.com/acme/pay.git"))).toBeNull();
    expect(await trivyRepoUrn("/r", urlIs("/srv/git/pay.git"))).toBeNull();
  });

  test("a remote lookup that throws: null", async () => {
    expect(await trivyRepoUrn("/r", () => Promise.reject(new Error("boom")))).toBeNull();
  });
});
