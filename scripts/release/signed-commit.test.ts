import { describe, expect, test } from "bun:test";
import {
  bytes,
  GITHUB_SIGNED,
  OID_HELLO_NL,
  signedCommitResponse,
} from "./signed-commit.test-helpers.ts";
import {
  assertCommitVerified,
  assertPayloadWithinLimit,
  buildBlobQuery,
  buildCommitInput,
  CREATE_COMMIT_MUTATION,
  classifyMutationResult,
  type DesiredFile,
  encodeContents,
  type FileChanges,
  gitBlobOid,
  isStaleHeadError,
  parseAddSpec,
  parseBlobQueryResult,
  parseCliArgs,
  parseNameWithOwner,
  payloadByteLength,
  planFileChanges,
  qualifyBranch,
  readCommitVerification,
  toRepoPath,
} from "./signed-commit.ts";

/** Blob oids verified against `git hash-object --stdin` on a real git. */
const OID_EMPTY = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
const OID_DOC = "bd9dbf5aae1a3862dd1526723246b20206e5fc37";

describe("gitBlobOid", () => {
  test("matches git's own object ids for known vectors", () => {
    expect(gitBlobOid(new Uint8Array(0))).toBe(OID_EMPTY);
    expect(gitBlobOid(bytes("hello\n"))).toBe(OID_HELLO_NL);
    expect(gitBlobOid(bytes("what is up, doc?"))).toBe(OID_DOC);
  });

  test("hashes raw bytes, so binary content with NULs and 0xFF is handled", () => {
    const binary = new Uint8Array([0x00, 0xff, 0x0a, 0x0d, 0x00, 0x80]);
    // Same value git would produce: sha1("blob 6\0" + those bytes).
    expect(gitBlobOid(binary)).toMatch(/^[0-9a-f]{40}$/);
    // Distinct content must not collide with a text-truncated-at-NUL reading.
    expect(gitBlobOid(binary)).not.toBe(gitBlobOid(new Uint8Array([0x00])));
  });
});

describe("toRepoPath", () => {
  test("converts Windows separators to the forward slashes the API requires", () => {
    expect(toRepoPath("Formula\\nimbus.rb")).toBe("Formula/nimbus.rb");
    expect(toRepoPath("bucket\\sub\\nimbus.json")).toBe("bucket/sub/nimbus.json");
  });
  test("strips a leading ./ or /", () => {
    expect(toRepoPath("./Formula/nimbus.rb")).toBe("Formula/nimbus.rb");
    expect(toRepoPath("/Formula/nimbus.rb")).toBe("Formula/nimbus.rb");
  });
  test("leaves an already-clean path alone", () => {
    expect(toRepoPath("bucket/nimbus.json")).toBe("bucket/nimbus.json");
  });
});

describe("encodeContents", () => {
  test("base64-encodes text", () => {
    expect(encodeContents(bytes("hello"))).toBe("aGVsbG8=");
  });
  test("round-trips arbitrary binary bytes", () => {
    const binary = new Uint8Array([0, 1, 2, 253, 254, 255, 0, 128]);
    const decoded = new Uint8Array(Buffer.from(encodeContents(binary), "base64"));
    expect([...decoded]).toEqual([...binary]);
  });
});

describe("planFileChanges", () => {
  const formula: DesiredFile = { path: "Formula/nimbus.rb", contents: bytes("hello\n") };

  test("adds a file that does not exist on the branch", () => {
    const plan = planFileChanges([formula], [], new Map([["Formula/nimbus.rb", null]]));
    expect(plan.isNoOp).toBe(false);
    expect(plan.changes.additions).toEqual([
      { path: "Formula/nimbus.rb", contents: encodeContents(bytes("hello\n")) },
    ]);
    expect(plan.changes.deletions).toBeUndefined();
  });

  test("adds a file whose remote blob oid differs", () => {
    const plan = planFileChanges([formula], [], new Map([["Formula/nimbus.rb", OID_DOC]]));
    expect(plan.isNoOp).toBe(false);
    expect(plan.changes.additions).toHaveLength(1);
  });

  test("is a no-op when the remote blob oid already matches the desired content", () => {
    const plan = planFileChanges([formula], [], new Map([["Formula/nimbus.rb", OID_HELLO_NL]]));
    expect(plan.isNoOp).toBe(true);
    expect(plan.unchanged).toEqual(["Formula/nimbus.rb"]);
    expect(plan.changes.additions).toBeUndefined();
  });

  test("normalizes Windows-separator desired paths before comparing and sending", () => {
    const plan = planFileChanges(
      [{ path: "Formula\\nimbus.rb", contents: bytes("hello\n") }],
      [],
      new Map([["Formula/nimbus.rb", OID_HELLO_NL]]),
    );
    expect(plan.isNoOp).toBe(true);
  });

  test("puts deletions in their own array, never mixed into additions", () => {
    const plan = planFileChanges([], ["old/nimbus.rb"], new Map([["old/nimbus.rb", OID_DOC]]));
    expect(plan.changes.deletions).toEqual([{ path: "old/nimbus.rb" }]);
    expect(plan.changes.additions).toBeUndefined();
    expect(plan.isNoOp).toBe(false);
  });

  test("drops a deletion for a path that is not on the branch (the API errors on it)", () => {
    const plan = planFileChanges([], ["gone.rb"], new Map([["gone.rb", null]]));
    expect(plan.changes.deletions).toBeUndefined();
    expect(plan.alreadyAbsent).toEqual(["gone.rb"]);
    expect(plan.isNoOp).toBe(true);
  });

  test("emits additions and deletions together when both apply", () => {
    const plan = planFileChanges(
      [formula],
      ["old.rb"],
      new Map([
        ["Formula/nimbus.rb", null],
        ["old.rb", OID_DOC],
      ]),
    );
    expect(plan.changes.additions).toHaveLength(1);
    expect(plan.changes.deletions).toEqual([{ path: "old.rb" }]);
  });
});

describe("assertPayloadWithinLimit", () => {
  const changes: FileChanges = { additions: [{ path: "a", contents: "x".repeat(1000) }] };

  test("passes under the ceiling", () => {
    expect(() => assertPayloadWithinLimit(changes, 10_000)).not.toThrow();
  });
  test("throws an actionable error over the ceiling", () => {
    expect(() => assertPayloadWithinLimit(changes, 100)).toThrow(/over the .* MiB ceiling/);
  });
  test("measures the base64 payload, not the source bytes", () => {
    expect(payloadByteLength(changes)).toBeGreaterThan(1000);
  });
});

describe("buildCommitInput", () => {
  test("produces the exact CreateCommitOnBranchInput wire shape", () => {
    const input = buildCommitInput({
      nameWithOwner: "nimbus-agent/homebrew-tap",
      branchName: "main",
      expectedHeadOid: "a".repeat(40),
      message: { headline: "nimbus 1.5.0" },
      changes: { additions: [{ path: "Formula/nimbus.rb", contents: "aGk=" }] },
    });
    expect(input).toEqual({
      branch: { repositoryNameWithOwner: "nimbus-agent/homebrew-tap", branchName: "main" },
      expectedHeadOid: "a".repeat(40),
      message: { headline: "nimbus 1.5.0" },
      fileChanges: { additions: [{ path: "Formula/nimbus.rb", contents: "aGk=" }] },
    });
  });
});

describe("isStaleHeadError / classifyMutationResult", () => {
  test("recognizes the STALE_DATA error type", () => {
    expect(isStaleHeadError([{ message: "whatever", type: "STALE_DATA" }])).toBe(true);
  });
  test("recognizes the expectedHeadOid mismatch message wordings", () => {
    expect(
      isStaleHeadError([{ message: 'Expected branch to point to "abc" but it did not.' }]),
    ).toBe(true);
    expect(isStaleHeadError([{ message: "main is at def456 but expected abc123" }])).toBe(true);
  });
  test("does NOT treat an unrelated error as stale (that would retry forever)", () => {
    expect(isStaleHeadError([{ message: "Resource not accessible by integration" }])).toBe(false);
  });

  test("classifies a successful mutation as ok with the commit oid + signature verdict", () => {
    const out = classifyMutationResult(signedCommitResponse("deadbeef"));
    expect(out.kind).toBe("ok");
    expect(out).toMatchObject({ kind: "ok", oid: "deadbeef", verification: { verified: true } });
  });

  test("still reports ok (a commit exists) when it is unsigned — the verdict rides along", () => {
    // Separation of concerns: classify answers "did a commit happen?", the
    // verification gate answers "is it acceptable?". Conflating them would make
    // an unsigned commit look like a retryable API failure.
    const out = classifyMutationResult({
      data: { createCommitOnBranch: { commit: { oid: "abc", signature: null } } },
    });
    expect(out).toMatchObject({ kind: "ok", oid: "abc", verification: { verified: false } });
  });
  test("classifies a stale-head failure as retryable", () => {
    const out = classifyMutationResult({ errors: [{ message: "x", type: "STALE_DATA" }] });
    expect(out.kind).toBe("stale");
  });
  test("classifies a permission failure as fatal", () => {
    const out = classifyMutationResult({
      errors: [{ message: "Resource not accessible by integration" }],
    });
    expect(out.kind).toBe("error");
  });
  test("classifies a missing commit oid as fatal rather than silently succeeding", () => {
    expect(classifyMutationResult({ data: { createCommitOnBranch: null } }).kind).toBe("error");
  });
});

// ---------------------------------------------------------------------------
// Signature verification. The whole point of createCommitOnBranch is that the
// commit comes out GitHub-Verified; these are the tests that make the workflow
// assert that rather than assume it.
// ---------------------------------------------------------------------------

describe("CREATE_COMMIT_MUTATION", () => {
  test("requests the signature fields the assertion reads", () => {
    // Drift guard: dropping any of these from the document would make every
    // response look like the "missing field" case forever.
    expect(CREATE_COMMIT_MUTATION).toContain("signature{");
    expect(CREATE_COMMIT_MUTATION).toContain("isValid");
    expect(CREATE_COMMIT_MUTATION).toContain("state");
    expect(CREATE_COMMIT_MUTATION).toContain("wasSignedByGitHub");
  });
});

describe("readCommitVerification", () => {
  const wrap = (commit: unknown): unknown => ({ createCommitOnBranch: { commit } });

  test("verified: the exact shape GitHub returns for a commit it signed", () => {
    const v = readCommitVerification(wrap({ oid: "abc", signature: GITHUB_SIGNED }));
    expect(v.verified).toBe(true);
    expect(v.state).toBe("VALID");
    expect(v.isValid).toBe(true);
    expect(v.wasSignedByGitHub).toBe(true);
  });

  test("null signature is UNVERIFIED — this is what a runner-pushed commit returns", () => {
    // Read live from an existing unsigned nimbus-agent/homebrew-tap commit:
    // `signature` comes back literally null. Treating null as "no data, assume
    // fine" would defeat the entire change.
    const v = readCommitVerification(wrap({ oid: "abc", signature: null }));
    expect(v.verified).toBe(false);
    expect(v.detail).toContain("UNSIGNED");
  });

  test("a MISSING signature field is unverified, and says the selection set drifted", () => {
    const v = readCommitVerification(wrap({ oid: "abc" }));
    expect(v.verified).toBe(false);
    expect(v.detail).toContain("CREATE_COMMIT_MUTATION");
  });

  test("isValid:false is unverified even when a signature object exists", () => {
    const v = readCommitVerification(
      wrap({ oid: "abc", signature: { isValid: false, state: "VALID", wasSignedByGitHub: true } }),
    );
    expect(v.verified).toBe(false);
  });

  test("a non-VALID GitSignatureState is unverified", () => {
    for (const state of ["UNSIGNED", "INVALID", "UNKNOWN_KEY", "EXPIRED_KEY", "BAD_CERT"]) {
      const v = readCommitVerification(
        wrap({ oid: "abc", signature: { isValid: true, state, wasSignedByGitHub: true } }),
      );
      expect(v.verified).toBe(false);
      expect(v.state).toBe(state);
    }
  });

  test("does not gate on wasSignedByGitHub (it reports which key, not validity)", () => {
    const v = readCommitVerification(
      wrap({ oid: "abc", signature: { isValid: true, state: "VALID", wasSignedByGitHub: false } }),
    );
    expect(v.verified).toBe(true);
    expect(v.wasSignedByGitHub).toBe(false);
  });

  test("wrong-typed fields read as missing rather than being coerced true", () => {
    const v = readCommitVerification(
      wrap({ oid: "abc", signature: { isValid: "true", state: 1, wasSignedByGitHub: "yes" } }),
    );
    expect(v.verified).toBe(false);
    expect(v.isValid).toBeNull();
    expect(v.state).toBeNull();
    expect(v.detail).toContain("<missing>");
  });

  test("an absent commit node, a non-object signature, and junk data are unverified", () => {
    expect(readCommitVerification({ createCommitOnBranch: null }).verified).toBe(false);
    expect(readCommitVerification(undefined).verified).toBe(false);
    expect(readCommitVerification(wrap({ oid: "a", signature: "VALID" })).verified).toBe(false);
    expect(readCommitVerification(wrap({ oid: "a", signature: [] })).verified).toBe(false);
  });

  test("always reports a non-empty reason, whatever the shape", () => {
    for (const commit of [null, {}, { signature: null }, { signature: 7 }]) {
      expect(readCommitVerification(wrap(commit)).detail.length).toBeGreaterThan(0);
    }
  });
});

describe("assertCommitVerified", () => {
  const ctx = { repo: "nimbus-agent/homebrew-tap", oid: "abc123" };

  test("passes a verified commit", () => {
    const v = readCommitVerification({
      createCommitOnBranch: { commit: { oid: "abc123", signature: GITHUB_SIGNED } },
    });
    expect(() => assertCommitVerified(v, ctx)).not.toThrow();
  });

  test("throws with the repo, the oid, the reason, and the required_signatures warning", () => {
    const v = readCommitVerification({
      createCommitOnBranch: { commit: { oid: "abc123", signature: null } },
    });
    expect(() => assertCommitVerified(v, ctx)).toThrow(/nimbus-agent\/homebrew-tap/);
    expect(() => assertCommitVerified(v, ctx)).toThrow(/abc123/);
    expect(() => assertCommitVerified(v, ctx)).toThrow(/NOT GitHub-verified/);
    expect(() => assertCommitVerified(v, ctx)).toThrow(/required_signatures/);
  });
});

describe("buildBlobQuery / parseBlobQueryResult", () => {
  test("passes paths as variables, aliased one per file", () => {
    const q = buildBlobQuery("nimbus-agent", "homebrew-tap", "abc123", [
      "Formula/nimbus.rb",
      "README.md",
    ]);
    expect(q.variables["e0"]).toBe("abc123:Formula/nimbus.rb");
    expect(q.variables["e1"]).toBe("abc123:README.md");
    expect(q.query).toContain("b0: object(expression:$e0)");
    expect(q.query).toContain("b1: object(expression:$e1)");
    // The path itself must never be interpolated into the document.
    expect(q.query).not.toContain("Formula/nimbus.rb");
  });
  test("normalizes Windows separators inside the expression variable", () => {
    const q = buildBlobQuery("o", "n", "abc", ["Formula\\nimbus.rb"]);
    expect(q.variables["e0"]).toBe("abc:Formula/nimbus.rb");
  });
  test("maps aliased results back onto paths, null when the blob is absent", () => {
    const map = parseBlobQueryResult({ repository: { b0: { oid: "aaa" }, b1: null } }, [
      "a.rb",
      "b.rb",
    ]);
    expect(map.get("a.rb")).toBe("aaa");
    expect(map.get("b.rb")).toBeNull();
  });
});

describe("parseNameWithOwner / qualifyBranch", () => {
  test("splits owner/name", () => {
    expect(parseNameWithOwner("nimbus-agent/scoop-bucket")).toEqual({
      owner: "nimbus-agent",
      name: "scoop-bucket",
    });
  });
  test("rejects a malformed repo", () => {
    expect(() => parseNameWithOwner("scoop-bucket")).toThrow(/owner\/name/);
    expect(() => parseNameWithOwner("a/b/c")).toThrow(/owner\/name/);
  });
  test("qualifies a bare branch name and leaves a qualified one alone", () => {
    expect(qualifyBranch("main")).toBe("refs/heads/main");
    expect(qualifyBranch("refs/heads/main")).toBe("refs/heads/main");
  });
});

describe("parseAddSpec / parseCliArgs", () => {
  test("splits --add on the first = so a local path may contain one", () => {
    expect(parseAddSpec("Formula/nimbus.rb=out/a=b.rb")).toEqual({
      repoPath: "Formula/nimbus.rb",
      localPath: "out/a=b.rb",
    });
  });
  test("rejects an --add without both halves", () => {
    expect(() => parseAddSpec("Formula/nimbus.rb")).toThrow(/--add expects/);
    expect(() => parseAddSpec("=out/nimbus.rb")).toThrow(/--add expects/);
  });
  test("parses a full publish invocation", () => {
    const args = parseCliArgs([
      "--repo",
      "nimbus-agent/homebrew-tap",
      "--message",
      "nimbus 1.5.0",
      "--add",
      "Formula/nimbus.rb=out/nimbus.rb",
    ]);
    expect(args.repo).toBe("nimbus-agent/homebrew-tap");
    expect(args.headline).toBe("nimbus 1.5.0");
    expect(args.branch).toBeUndefined();
    expect(args.adds).toEqual([{ repoPath: "Formula/nimbus.rb", localPath: "out/nimbus.rb" }]);
  });
  test("requires --repo, --message and at least one change", () => {
    expect(() => parseCliArgs(["--message", "m", "--add", "a=b"])).toThrow(/--repo/);
    expect(() => parseCliArgs(["--repo", "o/n", "--add", "a=b"])).toThrow(/--message/);
    expect(() => parseCliArgs(["--repo", "o/n", "--message", "m"])).toThrow(/--add or --delete/);
  });
  test("rejects an unknown flag instead of silently ignoring it", () => {
    expect(() => parseCliArgs(["--repo", "o/n", "--force", "yes"])).toThrow(/unknown flag/);
  });
});
