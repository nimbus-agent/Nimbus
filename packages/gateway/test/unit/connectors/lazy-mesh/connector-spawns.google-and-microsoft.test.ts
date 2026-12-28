import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { GOOGLE_OAUTH_PARSE_ERRORS } from "../../../../src/auth/google-oauth-parse-errors.ts";
import { getConnectorHealth } from "../../../../src/connectors/health.ts";
import {
  ensureGoogleDriveMcp,
  ensureMicrosoftBundleMcp,
  type GoogleTokenDeps,
} from "../../../../src/connectors/lazy-mesh/connector-spawns.ts";
import { LocalIndex } from "../../../../src/index/local-index.ts";
import {
  capturedClients,
  captureMcpClients,
  expectNoProcessEnvLeak,
  makeCtx,
} from "./connector-spawns.test-helpers.ts";

captureMcpClients();

/**
 * Per-service injected failure for `getValidGoogleAccessToken`, keyed by Google service id.
 *
 * A stored credential that is PRESENT but cannot produce an access token is the F11 case, and
 * it has two shapes: the payload does not parse (a `GOOGLE_OAUTH_PARSE_ERRORS` message) or the
 * provider refuses the refresh token (any other message). `classifyCredentialFailure`
 * splits on exactly that, so both are injectable here rather than fixed.
 */
const googleTokenFailure = new Map<string, unknown>();

const FAKE_GOOGLE_TOKEN: GoogleTokenDeps = {
  resolveGoogleOAuthVaultKey: async (vault, id) => {
    const perService: Record<string, string> = {
      google_drive: "google_drive.oauth",
      gmail: "google_gmail.oauth",
      google_photos: "google_photos.oauth",
      google_meet: "google_meet.oauth",
      google_calendar: "google_calendar.oauth",
    };
    const k = perService[id];
    if (k === undefined) return null;
    const v = await vault.get(k);
    return v !== null && v !== "" ? k : null;
  },
  getValidGoogleAccessToken: async (_vault, id): Promise<string> => {
    const injected = googleTokenFailure.get(id);
    if (injected !== undefined) throw injected;
    return `fake-google-${id}-access-token`;
  },
};

// Injected into ensureMicrosoftBundleMcp, not `mock.module`d (that leaked into
// chatops-bot-spawn.test.ts's default Graph-token resolver under `--no-isolate`).
const FAKE_MICROSOFT_TOKEN = async (): Promise<string> => "fake-microsoft-access-token";

/**
 * A real `LocalIndex` schema on an in-memory DB, not a hand-written stand-in: `transitionHealth`
 * writes `sync_state`, not a `connector_health` table, and a fixture that guesses the shape
 * fails for the wrong reason.
 */
const openHealthDbs: Database[] = [];

function healthDb(): Database {
  const db = new Database(":memory:");
  openHealthDbs.push(db);
  LocalIndex.ensureSchema(db);
  return db;
}

afterEach(() => {
  for (const db of openHealthDbs.splice(0)) db.close();
});

beforeEach(() => {
  googleTokenFailure.clear();
});

describe("ensureGoogleDriveMcp (Google bundle)", () => {
  test("no Google OAuth keys → no spawn", async () => {
    const { ctx, calls } = makeCtx();
    await ensureGoogleDriveMcp(ctx, FAKE_GOOGLE_TOKEN);
    expect(calls.setLazyClient).toHaveLength(0);
  });

  test("google_drive.oauth only → only drive server spawned", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("google_drive.oauth", '{"access_token":"x"}');
    await ensureGoogleDriveMcp(ctx, FAKE_GOOGLE_TOKEN);
    const servers = capturedClients[0]?.servers ?? {};
    expect(Object.keys(servers).sort((a, b) => a.localeCompare(b))).toEqual(["google_drive"]);
    expect(servers["google_drive"]?.env["GOOGLE_OAUTH_ACCESS_TOKEN"]).toBe(
      "fake-google-google_drive-access-token",
    );
    expectNoProcessEnvLeak(servers["google_drive"]?.env ?? {});
  });

  test("all Google services → drive + gmail + meet + calendar spawned with distinct tokens", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("google_drive.oauth", '{"access_token":"d"}');
    await vault.set("google_gmail.oauth", '{"access_token":"g"}');
    await vault.set("google_photos.oauth", '{"access_token":"p"}');
    await vault.set("google_meet.oauth", '{"access_token":"m"}');
    await vault.set("google_calendar.oauth", '{"access_token":"c"}');
    await ensureGoogleDriveMcp(ctx, FAKE_GOOGLE_TOKEN);
    const servers = capturedClients[0]?.servers ?? {};
    expect(Object.keys(servers).sort((a, b) => a.localeCompare(b))).toEqual([
      "gmail",
      "google_calendar",
      "google_drive",
      "google_meet",
    ]);
    expect(servers["google_calendar"]?.env["GOOGLE_OAUTH_ACCESS_TOKEN"]).toBe(
      "fake-google-google_calendar-access-token",
    );
    expect(Object.hasOwn(servers["google_calendar"]?.env ?? {}, "GOOGLE_OAUTH_SCOPES")).toBe(false);
    expect(servers["google_drive"]?.env["GOOGLE_OAUTH_ACCESS_TOKEN"]).toBe(
      "fake-google-google_drive-access-token",
    );
    expect(servers["gmail"]?.env["GOOGLE_OAUTH_ACCESS_TOKEN"]).toBe(
      "fake-google-gmail-access-token",
    );
    expect(servers["google_meet"]?.env["GOOGLE_OAUTH_ACCESS_TOKEN"]).toBe(
      "fake-google-google_meet-access-token",
    );
    for (const id of ["google_drive", "gmail", "google_meet", "google_calendar"] as const) {
      expectNoProcessEnvLeak(servers[id]?.env ?? {});
    }
  });

  test("GOOGLE_OAUTH_SCOPES reaches the Gmail child only (SA2: gmail_thread_archive needs gmail.modify)", async () => {
    const { ctx, vault } = makeCtx();
    const scopes = ["https://www.googleapis.com/auth/gmail.modify"];
    await vault.set("google_drive.oauth", '{"access_token":"d"}');
    await vault.set("google_meet.oauth", '{"access_token":"m"}');
    await vault.set("google_gmail.oauth", JSON.stringify({ access_token: "g", scopes }));
    await ensureGoogleDriveMcp(ctx, FAKE_GOOGLE_TOKEN);
    const servers = capturedClients[0]?.servers ?? {};
    expect(servers["gmail"]?.env["GOOGLE_OAUTH_SCOPES"]).toBe(scopes.join(" "));
    for (const id of ["google_drive", "google_meet"] as const) {
      expect(Object.hasOwn(servers[id]?.env ?? {}, "GOOGLE_OAUTH_SCOPES"), id).toBe(false);
    }
  });

  test("a Gmail credential that records no scopes passes none", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("google_gmail.oauth", '{"access_token":"g"}');
    await ensureGoogleDriveMcp(ctx, FAKE_GOOGLE_TOKEN);
    const servers = capturedClients[0]?.servers ?? {};
    expect(Object.hasOwn(servers["gmail"]?.env ?? {}, "GOOGLE_OAUTH_SCOPES")).toBe(false);
  });

  test("already running → no double-spawn", async () => {
    const { ctx, vault } = makeCtx({ existingClient: true });
    await vault.set("google_drive.oauth", '{"access_token":"x"}');
    await ensureGoogleDriveMcp(ctx, FAKE_GOOGLE_TOKEN);
    expect(capturedClients).toHaveLength(0);
  });
});

/**
 * F11 — one dead Google credential must not disable the other three Google connectors.
 *
 * `ensureGoogleDriveMcp` boots ONE mesh slot holding Drive, Gmail, Photos and Meet, and
 * `assemble-sync-registrations.ts` wires gmail's / photos' / meet's `ensureGoogleMcpRunning`
 * to it. So the loop that resolves a token per service is a shared fate: it used to `await
 * getValidGoogleAccessToken(...)` unguarded, and `google_drive` is first in the list.
 *
 * Observed in production: Drive's and Photos' refresh tokens had expired months earlier while
 * Gmail's was valid and accepted by Google. Every `nimbus connector sync gmail` failed with
 * `invalid_grant: Bad Request` — Drive's error, attributed to Gmail — and re-authing gmail
 * could never fix it. Note the asymmetry the guard already had: an ABSENT credential was
 * skipped by the `resolved === null` check, so deleting the vault key worked where
 * `nimbus connector pause google_drive` did not (pause gates the scheduler, not this call).
 *
 * The failure is INJECTED through this file's own `getValidGoogleAccessToken` mock rather than
 * planted as a malformed vault payload read by the real resolver. That is not a shortcut: the
 * real-resolver version of these tests lived in the src tree, was overwritten by whichever
 * google-access-token mock loaded first, and was red on macOS only — see the file header. What
 * F11 is about is the loop's reaction to a throw, and a thrown error is what is injected here.
 */
describe("ensureGoogleDriveMcp — a dead credential is isolated to its own service", () => {
  /** Unreadable stored payload — the deterministic stand-in for "present but unrefreshable". */
  const parseFailure = (): TypeError => new TypeError(GOOGLE_OAUTH_PARSE_ERRORS.invalidJson);

  test("gmail still boots when google_drive's stored credential cannot be used", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("google_drive.oauth", '{"access_token":"d"}');
    await vault.set("google_gmail.oauth", '{"access_token":"g"}');
    googleTokenFailure.set("google_drive", parseFailure());

    const registered = await ensureGoogleDriveMcp(ctx, FAKE_GOOGLE_TOKEN);

    expect(registered).toEqual(["gmail"]);
  });

  test("two dead credentials still leave the one healthy connector running", async () => {
    // The production shape exactly: Drive and a sibling dead, Gmail valid. Re-authing only
    // google_drive left gmail broken, because the sibling sits in the same loop.
    const { ctx, vault } = makeCtx();
    await vault.set("google_drive.oauth", '{"access_token":"d"}');
    await vault.set("google_meet.oauth", '{"access_token":"m"}');
    await vault.set("google_gmail.oauth", '{"access_token":"g"}');
    googleTokenFailure.set("google_drive", parseFailure());
    googleTokenFailure.set("google_meet", parseFailure());

    const registered = await ensureGoogleDriveMcp(ctx, FAKE_GOOGLE_TOKEN);

    expect(registered).toEqual(["gmail"]);
  });

  test("the failure is attributed to the service that owns the credential", async () => {
    // `sync_state.last_error` and `connector_health_history` used to name `gmail` — the one
    // Google connector whose credential was fine — because gmail's sync was what surfaced
    // Drive's throw. Health must record google_drive.
    const db = healthDb();
    const { ctx, vault } = makeCtx({ healthDb: db });
    await vault.set("google_drive.oauth", '{"access_token":"d"}');
    await vault.set("google_gmail.oauth", '{"access_token":"g"}');
    googleTokenFailure.set("google_drive", parseFailure());

    await ensureGoogleDriveMcp(ctx, FAKE_GOOGLE_TOKEN);

    const drive = getConnectorHealth(db, "google_drive");
    expect(drive.state).toBe("error");
    // A CLASSIFICATION, never the provider's own error text: `postToken` builds that from
    // `tokenErrorSummary`, which reads `error_description` straight out of the remote JSON, and
    // non-negotiable 3 keeps remote-controlled strings out of logs and stored state. The full
    // message still reaches `sync_state.last_error` for google_drive via its OWN sync failure.
    expect(drive.lastError ?? "").toContain("could not be read");
    expect(getConnectorHealth(db, "gmail").state).not.toBe("error");
  });

  test("a refused refresh classifies differently from an unreadable payload", async () => {
    // The other branch of `classifyCredentialFailure`. Both branches must stay reachable
    // and stay distinguishable — and neither may carry the provider's own words.
    const db = healthDb();
    const { ctx, vault } = makeCtx({ healthDb: db });
    await vault.set("google_drive.oauth", '{"access_token":"d"}');
    googleTokenFailure.set(
      "google_drive",
      new Error("Token exchange failed (invalid_grant: Bad Request)"),
    );

    await ensureGoogleDriveMcp(ctx, FAKE_GOOGLE_TOKEN);

    const lastError = getConnectorHealth(db, "google_drive").lastError ?? "";
    expect(lastError).toContain("would not exchange");
    expect(lastError).not.toContain("invalid_grant");
  });

  test("a thrown non-Error is never classified by its text", async () => {
    // Only an `Error`'s message is compared against the parse-failure messages. A bare string —
    // even one spelling a parse-failure message exactly — falls to the generic reason.
    const db = healthDb();
    const { ctx, vault } = makeCtx({ healthDb: db });
    await vault.set("google_drive.oauth", '{"access_token":"d"}');
    googleTokenFailure.set("google_drive", GOOGLE_OAUTH_PARSE_ERRORS.invalidJson);

    const registered = await ensureGoogleDriveMcp(ctx, FAKE_GOOGLE_TOKEN);

    expect(registered).toEqual([]);
    const lastError = getConnectorHealth(db, "google_drive").lastError ?? "";
    expect(lastError).toContain("would not exchange");
    expect(lastError).not.toContain("could not be read");
  });

  test("it warns with the failing service id, since nothing else surfaces this", async () => {
    const { ctx, vault, warnings } = makeCtx();
    await vault.set("google_drive.oauth", '{"access_token":"d"}');
    await vault.set("google_gmail.oauth", '{"access_token":"g"}');
    googleTokenFailure.set("google_drive", parseFailure());

    await ensureGoogleDriveMcp(ctx, FAKE_GOOGLE_TOKEN);

    expect(warnings.some((w) => w.bindings["serviceId"] === "google_drive")).toBe(true);
  });

  test("no server is registered when EVERY credential is dead", async () => {
    // Fail-closed, and identical to the all-absent case: the slot stays empty rather than
    // holding a half-built client. Each connector's own `sync()` then throws its OWN error.
    const { ctx, calls, vault } = makeCtx();
    await vault.set("google_drive.oauth", '{"access_token":"d"}');
    await vault.set("google_gmail.oauth", '{"access_token":"g"}');
    googleTokenFailure.set("google_drive", parseFailure());
    googleTokenFailure.set("gmail", parseFailure());

    await ensureGoogleDriveMcp(ctx, FAKE_GOOGLE_TOKEN);

    expect(calls.setLazyClient).toHaveLength(0);
    expect(capturedClients).toHaveLength(0);
  });

  test("the skip reason carries the remedy and no provider-controlled text", async () => {
    // The reason exists to be actionable. Whichever way the credential failed, re-auth is the
    // fix, and the line has to say so — a classification that only says "something went wrong"
    // would be a worse trade than the text it replaced.
    const db = healthDb();
    const { ctx, vault, warnings } = makeCtx({ healthDb: db });
    await vault.set("google_drive.oauth", '{"access_token":"d"}');
    googleTokenFailure.set("google_drive", parseFailure());

    await ensureGoogleDriveMcp(ctx, FAKE_GOOGLE_TOKEN);

    const logged = JSON.stringify(warnings);
    expect(logged).toContain("nimbus connector auth");
    expect(logged).not.toContain("vault payload");
    expect(warnings[0]?.bindings["reason"]).toContain("nimbus connector auth");
    expect(getConnectorHealth(db, "google_drive").lastError ?? "").not.toContain("vault payload");
  });
});

describe("ensureMicrosoftBundleMcp", () => {
  test("no Outlook scopes → onedrive/outlook/teams spawned with shared token and no scopes env", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("microsoft.oauth", '{"access_token":"x"}');
    await ensureMicrosoftBundleMcp(ctx, FAKE_MICROSOFT_TOKEN);
    const servers = capturedClients[0]?.servers ?? {};
    for (const id of ["onedrive", "outlook", "teams"] as const) {
      expect(servers[id]?.env["MICROSOFT_OAUTH_ACCESS_TOKEN"]).toBe("fake-microsoft-access-token");
      expectNoProcessEnvLeak(servers[id]?.env ?? {});
    }
    expect(servers["outlook"]?.env).not.toHaveProperty("MICROSOFT_OAUTH_SCOPES");
  });

  test("onedrive spawns under its own key, so only it carries *.sharepoint.com", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set("microsoft.oauth", '{"access_token":"x"}');
    await ensureMicrosoftBundleMcp(ctx, FAKE_MICROSOFT_TOKEN);
    const servers = capturedClients[0]?.servers ?? {};
    const wild = (id: string): unknown =>
      (
        JSON.parse(servers[id]?.env["NIMBUS_SANDBOX_POLICY_JSON"] ?? "{}") as {
          firstPartyWildcardHosts?: string[];
        }
      ).firstPartyWildcardHosts;
    expect(wild("onedrive")).toEqual(["*.sharepoint.com"]);
    expect(wild("outlook")).toBeUndefined();
    expect(wild("teams")).toBeUndefined();
  });

  test("outlook scopes present → MICROSOFT_OAUTH_SCOPES injected into outlook env only", async () => {
    const { ctx, vault } = makeCtx();
    await vault.set(
      "microsoft.oauth",
      JSON.stringify({ access_token: "x", scopes: ["Mail.Read", "Mail.Send"] }),
    );
    await ensureMicrosoftBundleMcp(ctx, FAKE_MICROSOFT_TOKEN);
    const servers = capturedClients[0]?.servers ?? {};
    expect(servers["outlook"]?.env["MICROSOFT_OAUTH_SCOPES"]).toBe("Mail.Read Mail.Send");
    expect(servers["onedrive"]?.env).not.toHaveProperty("MICROSOFT_OAUTH_SCOPES");
    expect(servers["teams"]?.env).not.toHaveProperty("MICROSOFT_OAUTH_SCOPES");
  });

  test("already running → no double-spawn", async () => {
    const { ctx } = makeCtx({ existingClient: true });
    await ensureMicrosoftBundleMcp(ctx, FAKE_MICROSOFT_TOKEN);
    expect(capturedClients).toHaveLength(0);
  });
});
