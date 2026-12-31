import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { git, initGitRepo } from "../../test/helpers/git-repo.ts";
import {
  parseRemoteUrl,
  type RemoteSpawn,
  remoteUrlOf,
  resolveRepoRemote,
  selectRemoteName,
} from "./repo-remote.ts";

/**
 * A `Bun.spawn` stand-in that records the argv of every call and replays a
 * queued `{ out, code }` result per call, in order (extra calls beyond the
 * queue degrade to a non-zero exit rather than throwing). Mirrors the
 * `fakeSpawn` shape in `connectors/blame-index-sync.test.ts`, extended to
 * capture calls so a test can assert a call did NOT happen — the property
 * that matters for the ambiguity short-circuit (case 3 below).
 */
function recordingSpawn(results: readonly { out: string; code: number }[]): {
  spawn: RemoteSpawn;
  calls: string[][];
} {
  const calls: string[][] = [];
  let i = 0;
  const spawn = ((cmd: string[]) => {
    calls.push(cmd);
    const r = results[i] ?? { out: "", code: 1 };
    i += 1;
    return {
      exited: Promise.resolve(r.code),
      stdout: new Response(r.out).body,
    } as unknown as ReturnType<typeof Bun.spawn>;
  }) as unknown as RemoteSpawn;
  return { spawn, calls };
}

/** A `Bun.spawn` stand-in that throws (ENOENT / abort), never a real spawn. */
const throwingSpawn = (() => {
  throw new Error("spawn failed");
}) as unknown as RemoteSpawn;

describe("parseRemoteUrl", () => {
  test("ssh form", () => {
    expect(parseRemoteUrl("git@github.com:nimbus-agent/Nimbus.git")).toEqual({
      service: "github",
      ownerName: "nimbus-agent/Nimbus",
    });
  });

  test("https form with .git suffix", () => {
    expect(parseRemoteUrl("https://github.com/nimbus-agent/Nimbus.git")).toEqual({
      service: "github",
      ownerName: "nimbus-agent/Nimbus",
    });
  });

  test("https form without .git suffix", () => {
    expect(parseRemoteUrl("https://github.com/nimbus-agent/Nimbus")).toEqual({
      service: "github",
      ownerName: "nimbus-agent/Nimbus",
    });
  });

  test("gitlab and bitbucket hosts", () => {
    expect(parseRemoteUrl("git@gitlab.com:group/proj.git")?.service).toBe("gitlab");
    expect(parseRemoteUrl("https://bitbucket.org/team/repo.git")?.service).toBe("bitbucket");
  });

  test("a trailing slash is tolerated", () => {
    expect(parseRemoteUrl("https://github.com/owner/repo/")?.ownerName).toBe("owner/repo");
  });

  test("an unrecognised host yields null", () => {
    expect(parseRemoteUrl("https://git.example.com/owner/repo.git")).toBeNull();
  });

  test("garbage yields null rather than throwing", () => {
    expect(parseRemoteUrl("")).toBeNull();
    expect(parseRemoteUrl("not a url")).toBeNull();
    expect(parseRemoteUrl("https://github.com/onlyowner")).toBeNull();
  });
});

describe("parseRemoteUrl: Azure Repos", () => {
  const api = { service: "azure_devops", ownerName: "acme/pay%20team/api" };

  test.each([
    ["https://dev.azure.com/Acme/Pay%20Team/_git/API"],
    ["https://me@dev.azure.com/acme/Pay%20Team/_git/API/"],
    ["git@ssh.dev.azure.com:v3/acme/Pay%20Team/API"],
    ["ssh://git@ssh.dev.azure.com/v3/acme/Pay%20Team/API"],
    ["https://acme.visualstudio.com/Pay%20Team/_git/API"],
    ["https://acme.visualstudio.com/DefaultCollection/Pay%20Team/_git/API"],
    ["acme@vs-ssh.visualstudio.com:v3/acme/Pay%20Team/API"],
  ])("%s", (raw) => {
    expect(parseRemoteUrl(raw)).toEqual(api);
  });

  test("without a project, project and repository have the same name", () => {
    expect(parseRemoteUrl("https://dev.azure.com/acme/_git/Pay")?.ownerName).toBe("acme/pay/pay");
  });

  test.each([
    ["https://dev.azure.com/acme/Pay/API"],
    ["https://dev.azure.com/acme"],
    ["git@ssh.dev.azure.com:acme/Pay/API"],
    ["https://dev.azure.com.evil.test/acme/Pay/_git/API"],
    ["https://github.com/acme/_git/pay"],
  ])("%s is none", (raw) => {
    expect(parseRemoteUrl(raw)).toBeNull();
  });
});

describe("selectRemoteName", () => {
  test("prefers origin whenever it exists", () => {
    expect(selectRemoteName(["upstream", "origin", "fork"])).toBe("origin");
  });

  test("uses the sole remote when origin is absent", () => {
    expect(selectRemoteName(["upstream"])).toBe("upstream");
  });

  // LOAD-BEARING: in a fork workflow `origin` is the user's fork and
  // `upstream` is canonical. Picking "the first" would bind a service to the
  // wrong repository, SILENTLY. Ambiguity must fail closed.
  test("returns null when origin is absent and two or more remotes exist", () => {
    expect(selectRemoteName(["upstream", "fork"])).toBeNull();
    expect(selectRemoteName(["a", "b", "c"])).toBeNull();
  });

  test("returns null when there are no remotes", () => {
    expect(selectRemoteName([])).toBeNull();
  });
});

// Every test below passes its fake explicitly via the injected `RemoteSpawn`
// parameter — none relies on the `Bun.spawn` default, so no test here can
// shell out to a real `git`.
describe("parseRemoteUrl with configured forge hosts (GitHub Enterprise Server)", () => {
  const extra = new Map([["ghe.example.com", "github"]]);

  test("maps a GHES ssh remote and an https remote (port in the URL) to github", () => {
    expect(parseRemoteUrl("git@ghe.example.com:acme/web.git", extra)).toEqual({
      service: "github",
      ownerName: "acme/web",
    });
    expect(parseRemoteUrl("https://ghe.example.com:8443/acme/web.git", extra)).toEqual({
      service: "github",
      ownerName: "acme/web",
    });
  });

  test("host match is case-insensitive", () => {
    expect(parseRemoteUrl("git@GHE.Example.COM:acme/web.git", extra)).toEqual({
      service: "github",
      ownerName: "acme/web",
    });
  });

  test("an unconfigured or lookalike host never maps", () => {
    expect(parseRemoteUrl("git@ghe.example.com:acme/web.git")).toBeNull();
    expect(parseRemoteUrl("git@ghe.example.com.evil.net:acme/web.git", extra)).toBeNull();
    expect(parseRemoteUrl("git@evil-ghe.example.com:acme/web.git", extra)).toBeNull();
  });

  test("the built-in SaaS hosts still map with the extra map supplied", () => {
    expect(parseRemoteUrl("https://github.com/o/r.git", extra)?.service).toBe("github");
  });
});

describe("resolveRepoRemote with configured forge hosts", () => {
  test("a GHES origin resolves only when its host is passed", async () => {
    const results = [
      { out: "origin\n", code: 0 },
      { out: "git@ghe.example.com:acme/web.git\n", code: 0 },
    ];
    expect(await resolveRepoRemote("/r", recordingSpawn(results).spawn)).toBeNull();
    expect(
      await resolveRepoRemote(
        "/r",
        recordingSpawn(results).spawn,
        new Map([["ghe.example.com", "github"]]),
      ),
    ).toEqual({ service: "github", ownerName: "acme/web" });
  });
});

describe("resolveRepoRemote", () => {
  test("origin present: returns the parsed remote and reads origin's URL", async () => {
    const { spawn, calls } = recordingSpawn([
      { out: "upstream\norigin\nfork\n", code: 0 },
      { out: "https://github.com/owner/repo.git\n", code: 0 },
    ]);
    expect(await resolveRepoRemote("/r", spawn)).toEqual({
      service: "github",
      ownerName: "owner/repo",
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(["git", "-C", "/r", "remote", "get-url", "origin"]);
  });

  test("no origin, exactly one other remote: that remote is used", async () => {
    const { spawn, calls } = recordingSpawn([
      { out: "upstream\n", code: 0 },
      { out: "https://github.com/owner/repo.git\n", code: 0 },
    ]);
    expect(await resolveRepoRemote("/r", spawn)).toEqual({
      service: "github",
      ownerName: "owner/repo",
    });
    expect(calls[1]).toEqual(["git", "-C", "/r", "remote", "get-url", "upstream"]);
  });

  // LOAD-BEARING: this is the short-circuit Task 6 relies on. Asserting only
  // the return value would pass even if the code wastefully (or dangerously)
  // shelled out to `get-url` on an ambiguous remote set before discarding the
  // result — so this asserts on the recorded calls too.
  test("no origin, two or more remotes: null, and get-url is never called", async () => {
    const { spawn, calls } = recordingSpawn([{ out: "upstream\nfork\n", code: 0 }]);
    expect(await resolveRepoRemote("/r", spawn)).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(["git", "-C", "/r", "remote"]);
  });

  test("`git remote` exits non-zero: null", async () => {
    const { spawn, calls } = recordingSpawn([{ out: "", code: 128 }]);
    expect(await resolveRepoRemote("/r", spawn)).toBeNull();
    expect(calls).toHaveLength(1);
  });

  test("`git remote get-url` exits non-zero: null", async () => {
    const { spawn } = recordingSpawn([
      { out: "origin\n", code: 0 },
      { out: "", code: 128 },
    ]);
    expect(await resolveRepoRemote("/r", spawn)).toBeNull();
  });

  test("spawn throws (git absent from PATH): null, no exception escapes", async () => {
    await expect(resolveRepoRemote("/r", throwingSpawn)).resolves.toBeNull();
  });
});

describe("remoteUrlOf", () => {
  test("origin present: origin's URL, trimmed, as given (a credential in it is the caller's to drop)", async () => {
    const { spawn, calls } = recordingSpawn([
      { out: "upstream\norigin\n", code: 0 },
      { out: "https://user:PLANT-TOKEN@github.com/acme/pay.git\n", code: 0 },
    ]);
    expect(await remoteUrlOf("/r", spawn)).toBe("https://user:PLANT-TOKEN@github.com/acme/pay.git");
    expect(calls[1]).toEqual(["git", "-C", "/r", "remote", "get-url", "origin"]);
  });

  test("the sole remote when there is no origin", async () => {
    const { spawn, calls } = recordingSpawn([
      { out: "upstream\n", code: 0 },
      { out: "git@gitlab.com:g/sub/p.git\n", code: 0 },
    ]);
    expect(await remoteUrlOf("/r", spawn)).toBe("git@gitlab.com:g/sub/p.git");
    expect(calls[1]).toEqual(["git", "-C", "/r", "remote", "get-url", "upstream"]);
  });

  test("two remotes without origin, no remote, a failing get-url, an empty URL or a throwing spawn: null", async () => {
    const two = recordingSpawn([{ out: "a\nb\n", code: 0 }]);
    expect(await remoteUrlOf("/r", two.spawn)).toBeNull();
    expect(two.calls).toHaveLength(1);
    expect(await remoteUrlOf("/r", recordingSpawn([{ out: "", code: 0 }]).spawn)).toBeNull();
    expect(
      await remoteUrlOf(
        "/r",
        recordingSpawn([
          { out: "origin\n", code: 0 },
          { out: "", code: 2 },
        ]).spawn,
      ),
    ).toBeNull();
    expect(
      await remoteUrlOf(
        "/r",
        recordingSpawn([
          { out: "origin\n", code: 0 },
          { out: "  \n", code: 0 },
        ]).spawn,
      ),
    ).toBeNull();
    expect(await remoteUrlOf("/r", throwingSpawn)).toBeNull();
  });
});

describe("remoteUrlOf never answers for an enclosing checkout", () => {
  const envOf = async (fn: (spawn: RemoteSpawn) => Promise<unknown>) => {
    const envs: Record<string, string>[] = [];
    const spawn = ((_cmd: string[], opts: { env: Record<string, string> }) => {
      envs.push(opts.env);
      return { exited: Promise.resolve(0), stdout: new Response("origin\n").body };
    }) as unknown as RemoteSpawn;
    await fn(spawn);
    return envs;
  };

  test("remoteUrlOf sets GIT_CEILING_DIRECTORIES to the root's parent on every git call", async () => {
    const root = join(tmpdir(), "outer", "inner");
    const envs = await envOf((s) => remoteUrlOf(root, s));
    expect(envs).toHaveLength(2);
    for (const env of envs) expect(env["GIT_CEILING_DIRECTORIES"]).toBe(dirname(root));
  });

  test("resolveRepoRemote (the ownership pass) keeps git's own discovery", async () => {
    const envs = await envOf((s) => resolveRepoRemote("/r", s));
    for (const env of envs) expect(env["GIT_CEILING_DIRECTORIES"]).toBeUndefined();
  });

  describe("against real git", () => {
    let base = "";
    beforeEach(() => {
      base = mkdtempSync(join(tmpdir(), "nimbus-remote-"));
    });
    afterEach(() => {
      rmSync(base, { recursive: true, force: true });
    });

    test("an empty .git inside an outer repository with an origin: null, not the outer origin", async () => {
      const outer = join(base, "outer");
      mkdirSync(outer);
      initGitRepo(outer);
      git(outer, "remote", "add", "origin", "https://github.com/acme/outer.git");
      const inner = join(outer, "pkg", "inner");
      mkdirSync(join(inner, ".git"), { recursive: true });
      // Without the ceiling, git walks up and answers for the outer checkout: the hazard is real here.
      expect(await resolveRepoRemote(inner)).toEqual({
        service: "github",
        ownerName: "acme/outer",
      });
      expect(await remoteUrlOf(inner)).toBeNull();
      expect(await remoteUrlOf(outer)).toBe("https://github.com/acme/outer.git");
    });

    test("a worktree-style .git file still resolves to its own repository", async () => {
      const main = join(base, "main");
      mkdirSync(main);
      initGitRepo(main);
      git(main, "remote", "add", "origin", "https://github.com/acme/main.git");
      const linked = join(base, "linked");
      mkdirSync(linked);
      writeFileSync(join(linked, ".git"), `gitdir: ${join(main, ".git")}\n`);
      expect(await remoteUrlOf(linked)).toBe("https://github.com/acme/main.git");
    });
  });
});

/**
 * Sonar `typescript:S8786`: the trailing-slash strip was `/\/+$/`, retried from
 * every start offset. Remote URLs come from `git remote -v` in a repository the
 * user may not control.
 *
 * Time-bounded for the same reason as the theme-label case: the regex produced
 * the right answer, so no correctness test could distinguish it.
 */
test("parseRemoteUrl stays linear on a degenerate slash run", () => {
  // THE SLASH RUN MUST BE INTERIOR. The old code stripped LEADING slashes first
  // (`^\/+`, linear and anchored), so a leading or trailing run never reached
  // the quadratic `\/+$` — both measured at ~0.1 ms against the old code, i.e.
  // tests that cannot fail. A run between two path segments does reach it:
  // 9.1 s against the old regex, ~1 ms against the current linear scan.
  const hostile = `https://github.com/a${"/".repeat(200_000)}x`;
  const started = performance.now();
  // Empty segments drop out, so this still parses as the repo `a/x`.
  expect(parseRemoteUrl(hostile)).toEqual({ service: "github", ownerName: "a/x" });
  expect(performance.now() - started).toBeLessThan(1000);
});

describe("windows console hygiene", () => {
  // Rationale in `connectors/blame-index-sync.test.ts`: the detached Gateway has no console of
  // its own, so an unhidden console child pops a visible window on Windows.
  test("git is spawned with windowsHide so no console window appears", async () => {
    const seen: Record<string, unknown>[] = [];
    const capturingSpawn = ((_cmd: readonly string[], opts: Record<string, unknown>) => {
      seen.push(opts);
      return { exited: Promise.resolve(1), stdout: new Response("").body };
    }) as unknown as RemoteSpawn;

    await resolveRepoRemote("/r", capturingSpawn);

    expect(seen.length).toBeGreaterThan(0);
    for (const opts of seen) {
      expect(opts["windowsHide"]).toBe(true);
    }
  });
});
