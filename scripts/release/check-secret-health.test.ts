import { describe, expect, test } from "bun:test";
import {
  classifyAppMint,
  classifyPatProbe,
  classifyProvenanceOutcome,
  composeProvenanceDetail,
  describePatOutcome,
  evaluateCertExpiry,
  safeParseDate,
  summarize,
} from "./check-secret-health.ts";

describe("classifyPatProbe", () => {
  test("repo-write: push true → ok, false → insufficient, 401 → dead", () => {
    const s = { kind: "repo-write", targetRepos: ["o/r"] } as const;
    expect(classifyPatProbe(s, { status: 200, scopes: null, push: true })).toBe("ok");
    expect(classifyPatProbe(s, { status: 200, scopes: null, push: false })).toBe("insufficient");
    expect(classifyPatProbe(s, { status: 401, scopes: null })).toBe("dead");
    expect(classifyPatProbe(s, { status: 500, scopes: null })).toBe("indeterminate");
  });
  test("scopes: required present → ok, absent → insufficient", () => {
    const s = { kind: "scopes", required: ["public_repo"] } as const;
    expect(classifyPatProbe(s, { status: 200, scopes: "public_repo, gist" })).toBe("ok");
    expect(classifyPatProbe(s, { status: 200, scopes: "gist" })).toBe("insufficient");
    expect(classifyPatProbe(s, { status: 401, scopes: null })).toBe("dead");
  });
  // The WINGET_PAT shape: a PARTIAL grant must not read as healthy. A `public_repo`-only
  // classic PAT probes 200 and looks fine, but cannot sync a fork across an upstream
  // `.github/workflows/` commit — the failure that froze winget at 1.19.1.
  test("scopes: ALL required must be present, a partial grant → insufficient", () => {
    const s = { kind: "scopes", required: ["public_repo", "workflow"] } as const;
    expect(classifyPatProbe(s, { status: 200, scopes: "public_repo, workflow, gist" })).toBe("ok");
    expect(classifyPatProbe(s, { status: 200, scopes: "public_repo" })).toBe("insufficient");
    expect(classifyPatProbe(s, { status: 200, scopes: "workflow" })).toBe("insufficient");
    expect(classifyPatProbe(s, { status: 200, scopes: "" })).toBe("insufficient");
  });
  // `repo` subsumes `public_repo` but is the only name reported, so a literal
  // membership test would call a WORKING token insufficient. Crying wolf at a healthy
  // credential is how the real finding gets ignored — the failure mode this file exists
  // to prevent. The implication is one-way: it never excuses a genuinely missing scope.
  test("scopes: a broader scope satisfies the narrower one it subsumes", () => {
    const s = { kind: "scopes", required: ["public_repo", "workflow"] } as const;
    expect(classifyPatProbe(s, { status: 200, scopes: "repo, workflow" })).toBe("ok");
    expect(classifyPatProbe(s, { status: 200, scopes: "repo" })).toBe("insufficient");
    // …and not the reverse: public_repo does NOT stand in for repo.
    const t = { kind: "scopes", required: ["repo"] } as const;
    expect(classifyPatProbe(t, { status: 200, scopes: "public_repo" })).toBe("insufficient");
  });
  test("alive: 200 → ok, 401 → dead, other → indeterminate", () => {
    const s = { kind: "alive" } as const;
    expect(classifyPatProbe(s, { status: 200, scopes: null })).toBe("ok");
    expect(classifyPatProbe(s, { status: 401, scopes: null })).toBe("dead");
    expect(classifyPatProbe(s, { status: 403, scopes: null })).toBe("indeterminate");
  });
});

describe("classifyAppMint", () => {
  test("success outcome → ok", () => {
    expect(classifyAppMint("success")).toBe("ok");
  });
  test("failure outcome → dead", () => {
    expect(classifyAppMint("failure")).toBe("dead");
  });
  test("skipped outcome → dead (fail-closed: a skipped mint step alerts)", () => {
    expect(classifyAppMint("skipped")).toBe("dead");
  });
  test("empty/unset outcome → dead (fail-closed: missing App secret alerts)", () => {
    expect(classifyAppMint("")).toBe("dead");
  });
});

describe("evaluateCertExpiry", () => {
  const now = new Date("2026-07-18T00:00:00Z");
  test("past → expired", () => {
    expect(evaluateCertExpiry(new Date("2026-07-17T00:00:00Z"), now, 21)).toBe("expired");
  });
  test("within threshold → expiring", () => {
    expect(evaluateCertExpiry(new Date("2026-08-01T00:00:00Z"), now, 21)).toBe("expiring");
  });
  test("beyond threshold → ok", () => {
    expect(evaluateCertExpiry(new Date("2026-09-01T00:00:00Z"), now, 21)).toBe("ok");
  });
  test("null (undecodable) → indeterminate", () => {
    expect(evaluateCertExpiry(null, now, 21)).toBe("indeterminate");
  });
  test("NaN date → indeterminate (never a false ok)", () => {
    expect(evaluateCertExpiry(new Date("nonsense"), now, 21)).toBe("indeterminate");
  });
});

describe("safeParseDate", () => {
  test("valid openssl notAfter string → Date", () => {
    expect(safeParseDate("Jul 18 12:00:00 2028 GMT")?.getUTCFullYear()).toBe(2028);
  });
  test("garbage → null", () => {
    expect(safeParseDate("not a date")).toBeNull();
  });
});

describe("summarize", () => {
  test("dead PAT or expired cert → hard failure", () => {
    const r = summarize([{ name: "RELEASE_PAT", kind: "pat", status: "dead", detail: "" }]);
    expect(r.hasHardFailure).toBe(true);
    expect(r.table).toContain("RELEASE_PAT");
  });
  test("expiring cert → warning, not hard failure", () => {
    const r = summarize([{ name: "GPG", kind: "cert", status: "expiring", detail: "12d" }]);
    expect(r.hasHardFailure).toBe(false);
    expect(r.hasWarning).toBe(true);
  });
  test("all ok → neither", () => {
    const r = summarize([{ name: "X", kind: "pat", status: "ok", detail: "" }]);
    expect(r.hasHardFailure).toBe(false);
    expect(r.hasWarning).toBe(false);
  });
  test("dead RELEASE_BOT_APP row (from classifyAppMint) → hard failure", () => {
    const r = summarize([
      {
        name: "RELEASE_BOT_APP",
        kind: "pat",
        status: classifyAppMint("failure"),
        detail: "scoped mint: Nimbus+homebrew-tap+scoop-bucket+linux-repo",
      },
    ]);
    expect(r.hasHardFailure).toBe(true);
    expect(r.table).toContain("RELEASE_BOT_APP");
  });
  test("ok RELEASE_BOT_APP row (from classifyAppMint) → not a hard failure", () => {
    const r = summarize([
      {
        name: "RELEASE_BOT_APP",
        kind: "pat",
        status: classifyAppMint("success"),
        detail: "scoped mint: Nimbus+homebrew-tap+scoop-bucket+linux-repo",
      },
    ]);
    expect(r.hasHardFailure).toBe(false);
  });
});

describe("classifyProvenanceOutcome", () => {
  test("passes through the action's known statuses", () => {
    expect(classifyProvenanceOutcome("ok")).toBe("ok");
    expect(classifyProvenanceOutcome("missing-provenance")).toBe("missing-provenance");
    expect(classifyProvenanceOutcome("source-mismatch")).toBe("source-mismatch");
    expect(classifyProvenanceOutcome("indeterminate")).toBe("indeterminate");
  });

  test("fails closed: unset or unrecognised is never ok", () => {
    // An empty string means the probe never reported (renamed step id, skipped
    // step, or an action that exits before writing output) — never the same
    // thing as a genuinely absent/unconfigured secret, so it must warn
    // (`indeterminate`), not silently pass as `not-configured` (review finding #1).
    expect(classifyProvenanceOutcome("")).toBe("indeterminate");
    expect(classifyProvenanceOutcome("weird")).toBe("indeterminate");
  });
});

describe("composeProvenanceDetail", () => {
  test("both empty (skipped probe) → the original static placeholder, unchanged", () => {
    expect(composeProvenanceDetail("", "")).toBe("latest published version");
  });

  test("version + action detail present → both are surfaced together", () => {
    expect(
      composeProvenanceDetail(
        "1.3.0",
        "repository https://github.com/attacker/x != https://github.com/nimbus-agent/nimbus-sdk",
      ),
    ).toBe(
      "v1.3.0: repository https://github.com/attacker/x != https://github.com/nimbus-agent/nimbus-sdk",
    );
  });

  test("version present, action detail empty → just the version, no dangling separator", () => {
    expect(composeProvenanceDetail("0.5.0", "")).toBe("v0.5.0");
  });

  test("version empty, action detail present → detail alone with an explicit unknown-version marker", () => {
    expect(composeProvenanceDetail("", "no SLSA provenance predicate — publish degraded")).toBe(
      "unknown version: no SLSA provenance predicate — publish degraded",
    );
  });
});

describe("describePatOutcome", () => {
  test("a dead PAT says, in words, that the provider rejected it right now", () => {
    const detail = describePatOutcome("dead", { kind: "alive" });
    expect(detail.toLowerCase()).toContain("rejected");
    expect(detail.toLowerCase()).toContain("now");
  });

  test("a healthy PAT keeps the original strategy-kind detail", () => {
    expect(describePatOutcome("ok", { kind: "scopes", required: ["public_repo"] })).toBe("scopes");
  });
});
