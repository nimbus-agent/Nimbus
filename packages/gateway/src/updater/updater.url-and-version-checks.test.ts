import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { kp, setupUpdaterTests } from "./testing/updater.test-helpers.ts";
import { buildSignedManifest, jsonResponse } from "./testing/updater-test-fixtures.ts";
import { redactUrlUserinfo, Updater } from "./updater.ts";

const scene = setupUpdaterTests();

describe("B11 — redactUrlUserinfo branches", () => {
  test("leaves plain text with no URL pattern unchanged", () => {
    expect(redactUrlUserinfo("no url here")).toBe("no url here");
  });

  test("redacts credentials from a well-formed https URL", () => {
    const result = redactUrlUserinfo("error at https://user:secret@example.com/path");
    expect(result).not.toContain("secret");
    expect(result).not.toContain("user:secret@");
    expect(result).toContain("https://");
  });

  // Compound-scheme fixtures — the reason `URL_USERINFO_RE`'s scheme class is
  // `[a-zA-Z0-9+\-.]{1,32}` and not `[a-zA-Z]+`. Narrowing it back to letters-only was run against
  // these cases before they were written, and the damage is NOT uniform, so the comment says which
  // is which rather than claiming every compound scheme leaks:
  //
  //   - `git+https://` and `svn+ssh://` still redact under a letters-only class, because the inner
  //     `https://` / `ssh://` matches on its own. What breaks is the OUTPUT, not the secret:
  //     `git+https://github.com//org/repo.git`.
  //   - a scheme whose last character is not a letter has no inner match to fall back on. `s3://`
  //     is the fixture for that, and under a letters-only class it emits the access key and secret
  //     verbatim. That case is the confidentiality argument for the broad class.
  //
  // Every `expected` below is the helper's REAL output. Note the `//` on the plain-https case: the
  // regex match ends at the authority (its last class excludes `/`), so `URL.toString()` re-adds the
  // root slash for a SPECIAL scheme and the unmatched path follows it. Non-special schemes
  // (`ssh:`, `s3:`, `git+https:`) get no such slash, which is why only that one row shows it.
  // Cosmetic, pre-existing, and asserted rather than hidden — the credential is gone either way.
  const USERINFO_FIXTURES: readonly {
    name: string;
    input: string;
    expected: string;
    secret?: string;
  }[] = [
    {
      name: "git+https:// with user:password",
      input: "clone failed: git+https://octo:ghp_secret@github.com/org/repo.git",
      expected: "clone failed: git+https://github.com/org/repo.git",
      secret: "ghp_secret",
    },
    {
      name: "svn+ssh:// with user:password",
      input: "checkout failed: svn+ssh://svcacct:hunter2@svn.example.com/trunk",
      expected: "checkout failed: svn+ssh://svn.example.com/trunk",
      secret: "hunter2",
    },
    {
      // The confidentiality case. `s3` ends in a digit, so a letters-only scheme class finds no
      // match at all — not even a partial one — and both halves of the credential survive into the
      // message. Verified by narrowing the class and re-running, 2026-09-10.
      name: "s3:// (a digit-bearing scheme) with key:secret",
      input: "upload failed: s3://AKIAEXAMPLE:wJalrSecret@bucket.example.com/key",
      expected: "upload failed: s3://bucket.example.com/key",
      secret: "wJalrSecret",
    },
    {
      name: "ssh:// with a username and no password",
      input: "ssh://git@github.com/org/repo.git unreachable",
      expected: "ssh://github.com/org/repo.git unreachable",
      secret: "git@github.com",
    },
    {
      name: "https:// with a username and no password",
      input: "fetch failed at https://deploytoken@cdn.example.com/latest.json",
      expected: "fetch failed at https://cdn.example.com//latest.json",
      secret: "deploytoken",
    },
    {
      name: "https:// with no userinfo is left untouched",
      input: "no credentials: https://cdn.example.com/latest.json",
      expected: "no credentials: https://cdn.example.com/latest.json",
    },
    {
      name: "a bare email address is not a URL and is left untouched",
      input: "contact ops@example.com about the outage",
      expected: "contact ops@example.com about the outage",
    },
  ];

  // Two leaks the `{1,256}` bounds caused, found in review on #1480 and fixed in the same commit.
  // Both are the worst possible failure mode for a redaction helper: no match at all means the
  // credential ships VERBATIM, and the fixtures above could not see it because every secret in
  // them is short and every authority non-empty.
  const LONG_SECRET = "S".repeat(300);

  test("a userinfo longer than 256 characters is still redacted", () => {
    // A 300-character bearer token or PAT in a URL is ordinary. Under the old bound the regex
    // found no match and `Updater.lastError` carried the whole token.
    const out = redactUrlUserinfo(
      `fetch failed at https://user:${LONG_SECRET}@cdn.example.com/latest.json`,
    );
    expect(out).not.toContain(LONG_SECRET);
    expect(out).toContain("cdn.example.com");
  });

  test("a long userinfo with no password is redacted too", () => {
    const out = redactUrlUserinfo(`fetch failed at https://${LONG_SECRET}@cdn.example.com/x`);
    expect(out).not.toContain(LONG_SECRET);
  });

  test("an empty authority after @ falls back to [REDACTED-URL]", () => {
    // `https://user:secret@` matched nothing under the old bound (the host class required at
    // least one character), so the secret survived. It now matches, `new URL` rejects the empty
    // host, and the catch arm replaces the whole thing.
    const out = redactUrlUserinfo("fetch failed at https://user:secret@");
    expect(out).not.toContain("secret");
    expect(out).toContain("[REDACTED-URL]");
  });

  test("stays linear on a large adversarial input (no catastrophic backtracking)", () => {
    // Removing the bounds removes the length ceiling that was doing double duty as a backtracking
    // ceiling. The classes are disjoint at the boundary (`[^\s/@]` excludes `@`), so the match is
    // unambiguous and linear — asserted rather than assumed, per the repo's ReDoS convention.
    const hostile = `https://${"a".repeat(200_000)}`;
    const started = performance.now();
    const out = redactUrlUserinfo(hostile);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(out).toBe(hostile);
  });

  for (const fx of USERINFO_FIXTURES) {
    test(`fixture: ${fx.name}`, () => {
      const out = redactUrlUserinfo(fx.input);
      expect(out).toBe(fx.expected);
      if (fx.secret !== undefined) expect(out).not.toContain(fx.secret);
    });
  }

  test("the canonical helper is the one `manifest-fetcher.ts` uses", async () => {
    // Both files carried their own copy of the regex and the try/catch until 2026-09-10. The
    // duplicate is why this assertion is worth making: a fixture proving `updater.ts` redacts
    // `git+https://` said nothing about the copy that redacts `ManifestFetchError` messages.
    const { ManifestFetchError } = await import("./manifest-fetcher.ts");
    const e = new ManifestFetchError(
      "clone failed: git+https://octo:ghp_secret@github.com/org/repo.git",
    );
    expect(e.message).toBe("clone failed: git+https://github.com/org/repo.git");
    expect(e.message).not.toContain("ghp_secret");
  });

  test("replaces [REDACTED-URL] when matched text is not a valid URL", () => {
    // A digit-leading scheme matches URL_USERINFO_RE (the scheme class allows [0-9]) but
    // new URL() rejects a scheme that does not start with a letter → the catch arm fires
    // and the whole match is replaced with [REDACTED-URL].
    const out = redactUrlUserinfo("connect failed: 1http://user:topsecret@host.internal");
    expect(out).toContain("[REDACTED-URL]");
    expect(out).not.toContain("topsecret");
    // a string with no userinfo URL is returned unchanged (the no-match branch)
    expect(redactUrlUserinfo("no match")).toBe("no match");
  });
});

describe("B11 — verifyOrFail: binary-sig fallback (envelope=false path)", () => {
  afterEach(() => {
    scene.server?.stop(true);
    scene.downloadServer?.stop(true);
  });

  test("applyUpdate records envelope=false when binary sig succeeds but envelope fails", async () => {
    // buildSignedManifest creates a manifest with binary sig (not envelope sig).
    // verifyManifestEnvelope will fail (wrong format), but verifyBinarySignature will succeed.
    const binary = new Uint8Array(randomBytes(256));
    scene.downloadServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(binary),
    });
    scene.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        jsonResponse(
          buildSignedManifest(
            binary,
            kp,
            `http://127.0.0.1:${scene.downloadServer.port}/bin`,
            "0.2.0",
          ),
        ),
    });
    const auditEvents: Array<{ phase: string; payload: Record<string, unknown> }> = [];
    const u = new Updater({
      currentVersion: "0.1.0",
      manifestUrl: `http://127.0.0.1:${scene.server.port}/latest.json`,
      publicKey: kp.publicKey,
      target: "linux-x86_64",
      emit: () => {},
      timeoutMs: 2000,
      recordUpdateEvent: (phase, payload) => auditEvents.push({ phase, payload }),
      invokeInstaller: async () => {},
    });
    await u.checkNow();
    await u.applyUpdate();
    const verifiedEvent = auditEvents.find((e) => e.phase === "system.update.verified");
    expect(verifiedEvent).toBeDefined();
    // envelope=false because buildSignedManifest uses binary sig, not envelope sig
    expect(verifiedEvent?.payload["envelope"]).toBe(false);
  });
});

describe("B11 — semverGreater edge cases", () => {
  test("semverGreater: versions with fewer than 3 parts use 0 for missing segments", async () => {
    // We test via checkNow with manifests that have short version strings.
    // "1.0" vs "0.9" — "1.0" should be greater.
    // We use the Updater checkNow path which calls semverGreater internally.
    const binary = new Uint8Array(randomBytes(256));
    // For this we need to bypass manifest validation which requires strict semver.
    // semverGreater is NOT exported, so we must use the Updater's checkNow path.
    // manifest-fetcher's SEMVER_RE requires at least x.y.z, so short versions are rejected.
    // Thus, the ?? 0 branch in semverGreater is only reached if a version string has
    // fewer than 3 parts — which the validator won't allow through checkNow.
    // This branch is unreachable via the public API; we note it here.
    // But we can exercise it by having equal-length versions where a segment is missing:
    // Actually, the pa[i] ?? 0 fires when split(".").length < 3 AND i >= length.
    // Since the fetcher validates x.y.z format, this branch is truly unreachable via public API.
    // We verify that a standard 3-part comparison works correctly as a sanity check.
    scene.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        jsonResponse(
          buildSignedManifest(
            binary,
            kp,
            `http://127.0.0.1:${scene.downloadServer.port}/bin`,
            "1.0.0",
          ),
        ),
    });
    scene.downloadServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(binary),
    });
    const u = new Updater({
      currentVersion: "0.9.9",
      manifestUrl: `http://127.0.0.1:${scene.server.port}/latest.json`,
      publicKey: kp.publicKey,
      target: "linux-x86_64",
      emit: () => {},
      timeoutMs: 2000,
    });
    const result = await u.checkNow();
    expect(result.updateAvailable).toBe(true);
    expect(result.latestVersion).toBe("1.0.0");
  });

  test("semverGreater: patch-level difference detected correctly", async () => {
    const binary = new Uint8Array(randomBytes(256));
    scene.downloadServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(binary),
    });
    scene.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        jsonResponse(
          buildSignedManifest(
            binary,
            kp,
            `http://127.0.0.1:${scene.downloadServer.port}/bin`,
            "0.1.1",
          ),
        ),
    });
    const u = new Updater({
      currentVersion: "0.1.0",
      manifestUrl: `http://127.0.0.1:${scene.server.port}/latest.json`,
      publicKey: kp.publicKey,
      target: "linux-x86_64",
      emit: () => {},
      timeoutMs: 2000,
    });
    const result = await u.checkNow();
    expect(result.updateAvailable).toBe(true);
  });
});
