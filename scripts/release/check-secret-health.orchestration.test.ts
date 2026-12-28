import { describe, expect, test } from "bun:test";
import {
  BROKEN_HEADING,
  classifyAppMint,
  type PatStrategy,
  runSecretHealth,
} from "./check-secret-health.ts";
import { createFakeApi } from "./gh-api.test-helpers.ts";
import { computeStateHash, markerFor, openOrUpdateHealthIssue } from "./open-health-issue.ts";

describe("runSecretHealth (orchestration)", () => {
  test("hard failure: a dead PAT opens/updates the secret-health issue and returns hardFailure:true", async () => {
    const api = createFakeApi({
      probeResults: { "dead-token": { status: 401, scopes: null } },
    });
    const result = await runSecretHealth({
      api,
      now: new Date("2026-07-18T00:00:00Z"),
      thresholdDays: 21,
      pats: [
        {
          env: "RELEASE_PAT",
          token: "dead-token",
          strategy: { kind: "alive" } as PatStrategy,
        },
      ],
      certs: [],
    });
    expect(result.hardFailure).toBe(true);
    expect(api.calls.ensureLabel.length).toBe(1);
    expect(api.calls.createIssue.length).toBe(1);
    expect(api.calls.closeIssue.length).toBe(0);
  });

  test("all healthy: probes ok + certs decode far-future → closes any open issue, returns hardFailure:false", async () => {
    const existingBody = `${markerFor("secret-health")}\n<!-- release-health-state:stale -->\n\nprevious alert`;
    const api = createFakeApi({
      probeResults: { "good-token": { status: 200, scopes: null } },
      existingIssues: [{ number: 7, body: existingBody, createdAt: "2020-01-01T00:00:00Z" }],
    });
    const farFuture = new Date(Date.now() + 1000 * 60 * 60 * 24 * 400);
    const result = await runSecretHealth({
      api,
      now: new Date(),
      thresholdDays: 21,
      pats: [
        {
          env: "RELEASE_PAT",
          token: "good-token",
          strategy: { kind: "alive" } as PatStrategy,
        },
      ],
      certs: [
        {
          name: "GPG_SIGNING_SUBKEY",
          secretEnv: "GPG_SIGNING_SUBKEY",
          passwordEnv: "GPG_PASSPHRASE",
          present: true,
          decode: async () => farFuture,
        },
      ],
    });
    expect(result.hardFailure).toBe(false);
    expect(api.calls.closeIssue.length).toBe(1);
    expect(api.calls.createIssue.length).toBe(0);
    expect(api.calls.updateIssue.length).toBe(0);
  });

  test("repo-write multi-repo: push:true on every target repo → ok, no hard failure (T4)", async () => {
    const api = createFakeApi({
      probeResults: { "pm-token": { status: 200, scopes: null } },
      repoPermsByRepo: {
        "nimbus-agent/homebrew-tap": { push: true },
        "nimbus-agent/scoop-bucket": { push: true },
      },
    });
    const result = await runSecretHealth({
      api,
      now: new Date("2026-07-18T00:00:00Z"),
      thresholdDays: 21,
      pats: [
        {
          env: "PACKAGE_MANAGER_PAT",
          token: "pm-token",
          strategy: {
            kind: "repo-write",
            targetRepos: ["nimbus-agent/homebrew-tap", "nimbus-agent/scoop-bucket"],
          } as PatStrategy,
        },
      ],
      certs: [],
    });
    expect(result.hardFailure).toBe(false);
    expect(api.calls.getRepoPermissions.length).toBe(2);
    expect(api.calls.createIssue.length).toBe(0);
  });

  test("repo-write multi-repo: push:false on one target repo → insufficient hard failure (T4)", async () => {
    const api = createFakeApi({
      probeResults: { "pm-token": { status: 200, scopes: null } },
      repoPermsByRepo: {
        "nimbus-agent/homebrew-tap": { push: true },
        "nimbus-agent/scoop-bucket": { push: false },
      },
    });
    const result = await runSecretHealth({
      api,
      now: new Date("2026-07-18T00:00:00Z"),
      thresholdDays: 21,
      pats: [
        {
          env: "PACKAGE_MANAGER_PAT",
          token: "pm-token",
          strategy: {
            kind: "repo-write",
            targetRepos: ["nimbus-agent/homebrew-tap", "nimbus-agent/scoop-bucket"],
          } as PatStrategy,
        },
      ],
      certs: [],
    });
    expect(result.hardFailure).toBe(true);
    expect(api.calls.createIssue.length).toBe(1);
  });

  test("extraRows: a dead App-mint row (classifyAppMint) opens the issue and returns hardFailure:true, even with otherwise-healthy pats/certs", async () => {
    const api = createFakeApi({
      probeResults: { "good-token": { status: 200, scopes: null } },
    });
    const result = await runSecretHealth({
      api,
      now: new Date("2026-07-18T00:00:00Z"),
      thresholdDays: 21,
      pats: [
        {
          env: "WINGET_PAT",
          token: "good-token",
          strategy: { kind: "alive" } as PatStrategy,
        },
      ],
      certs: [],
      extraRows: [
        {
          name: "RELEASE_BOT_APP",
          kind: "pat",
          status: classifyAppMint("skipped"),
          detail: "scoped mint: Nimbus+homebrew-tap+scoop-bucket+linux-repo",
        },
      ],
    });
    expect(result.hardFailure).toBe(true);
    expect(api.calls.createIssue.length).toBe(1);
  });

  test("extraRows: an ok App-mint row does not trigger a hard failure", async () => {
    const api = createFakeApi({
      probeResults: { "good-token": { status: 200, scopes: null } },
    });
    const result = await runSecretHealth({
      api,
      now: new Date("2026-07-18T00:00:00Z"),
      thresholdDays: 21,
      pats: [
        {
          env: "WINGET_PAT",
          token: "good-token",
          strategy: { kind: "alive" } as PatStrategy,
        },
      ],
      certs: [],
      extraRows: [
        {
          name: "RELEASE_BOT_APP",
          kind: "pat",
          status: classifyAppMint("success"),
          detail: "scoped mint: Nimbus+homebrew-tap+scoop-bucket+linux-repo",
        },
      ],
    });
    expect(result.hardFailure).toBe(false);
    expect(api.calls.createIssue.length).toBe(0);
  });

  // --- the guard this split must never weaken ---
  test("DEAD STILL FAILS: a dead PAT hard-fails even when a deadline row is also present", async () => {
    // The regression this guards: softening the deadline row (so the weekly job
    // stops being red on a scheduled expiry) must not soften the row next to it.
    // A credential the provider just rejected is broken NOW and exits 1, always.
    const api = createFakeApi({ probeResults: { "dead-token": { status: 401, scopes: null } } });
    const result = await runSecretHealth({
      api,
      now: new Date("2026-07-29T00:00:00Z"),
      thresholdDays: 21,
      pats: [
        { env: "WINGET_PAT", token: "dead-token", strategy: { kind: "alive" } as PatStrategy },
      ],
      certs: [],
      extraRows: [
        {
          name: "nimbus-vscode/VSCE_PAT",
          kind: "inventory",
          status: "deadline-approaching",
          detail: "hard deadline 2026-09-20 in 53d",
        },
      ],
    });
    expect(result.hardFailure).toBe(true);
    expect(api.calls.createIssue.length).toBe(1);
    const body = String(api.calls.createIssue[0]?.[1] ?? "");
    expect(body).toContain(BROKEN_HEADING);
    expect(body).toContain("WINGET_PAT");
  });

  test("an approaching deadline alone files the issue but does NOT fail the job", async () => {
    const api = createFakeApi();
    const result = await runSecretHealth({
      api,
      now: new Date("2026-07-29T00:00:00Z"),
      thresholdDays: 21,
      pats: [],
      certs: [],
      extraRows: [
        {
          name: "nimbus-vscode/VSCE_PAT",
          kind: "inventory",
          status: "deadline-approaching",
          detail: "hard deadline 2026-09-20 in 53d",
        },
      ],
    });
    expect(result.hardFailure).toBe(false);
    expect(api.calls.createIssue.length).toBe(1);
    expect(api.calls.closeIssue.length).toBe(0);
  });

  test("the same deadline inside the critical window DOES fail the job", async () => {
    const api = createFakeApi();
    const result = await runSecretHealth({
      api,
      now: new Date("2026-09-10T00:00:00Z"),
      thresholdDays: 21,
      pats: [],
      certs: [],
      extraRows: [
        {
          name: "nimbus-vscode/VSCE_PAT",
          kind: "inventory",
          status: "deadline-critical",
          detail: "hard deadline 2026-09-20 in 10d",
        },
      ],
    });
    expect(result.hardFailure).toBe(true);
  });

  test("repo-write: a repo perms-lookup error object → indeterminate, NOT a hard failure (T6)", async () => {
    const api = createFakeApi({
      probeResults: { "pm-token": { status: 200, scopes: null } },
      repoPermsByRepo: {
        "nimbus-agent/homebrew-tap": { status: 500 },
        "nimbus-agent/scoop-bucket": { push: true },
      },
    });
    const result = await runSecretHealth({
      api,
      now: new Date("2026-07-18T00:00:00Z"),
      thresholdDays: 21,
      pats: [
        {
          env: "PACKAGE_MANAGER_PAT",
          token: "pm-token",
          strategy: {
            kind: "repo-write",
            targetRepos: ["nimbus-agent/homebrew-tap", "nimbus-agent/scoop-bucket"],
          } as PatStrategy,
        },
      ],
      certs: [],
    });
    // indeterminate is a warning, not a hard failure — an errored perms lookup must never
    // masquerade as a false "insufficient".
    expect(result.hardFailure).toBe(false);
    expect(api.calls.createIssue.length).toBe(1);
  });
});

describe("openOrUpdateHealthIssue", () => {
  test("no existing issue: creates the issue and ensures the label", async () => {
    const api = createFakeApi();
    await openOrUpdateHealthIssue(api, {
      key: "secret-health",
      title: "🔑 alert",
      body: "table",
      state: "state-1",
    });
    expect(api.calls.ensureLabel.length).toBe(1);
    expect(api.calls.createIssue.length).toBe(1);
    expect(api.calls.updateIssue.length).toBe(0);
  });

  test("existing issue, state hash differs: updates the issue AND comments", async () => {
    const oldHash = computeStateHash("state-old");
    const existingBody = `${markerFor("secret-health")}\n<!-- release-health-state:${oldHash} -->\n\nold table`;
    const api = createFakeApi({
      existingIssues: [{ number: 42, body: existingBody, createdAt: "2020-01-01T00:00:00Z" }],
    });
    await openOrUpdateHealthIssue(api, {
      key: "secret-health",
      title: "🔑 alert",
      body: "new table",
      state: "state-new",
    });
    expect(api.calls.updateIssue.length).toBe(1);
    expect(api.calls.commentIssue.length).toBe(1);
  });

  test("existing issue, state hash identical: updates the issue but does NOT comment", async () => {
    const sameHash = computeStateHash("state-same");
    const existingBody = `${markerFor("secret-health")}\n<!-- release-health-state:${sameHash} -->\n\nsame table`;
    const api = createFakeApi({
      existingIssues: [{ number: 43, body: existingBody, createdAt: "2020-01-01T00:00:00Z" }],
    });
    await openOrUpdateHealthIssue(api, {
      key: "secret-health",
      title: "🔑 alert",
      body: "same table",
      state: "state-same",
    });
    expect(api.calls.updateIssue.length).toBe(1);
    expect(api.calls.commentIssue.length).toBe(0);
  });
});
