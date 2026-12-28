import { describe, expect, test } from "bun:test";
import type { StandupIdentity } from "./_lib/standup-types.ts";
import { emitStandupBrief, StandupIdentityUnresolvedError } from "./standup.ts";
import { DAY, emptyDb, insertItem, ME, openPrMeta } from "./testing/standup.test-helpers.ts";

/**
 * The `standup.briefReady` payload, or a failure that says the notification never arrived.
 *
 * Replaces three `(ready?.params as {...}).findings` casts. Biome rejected one of those as unsafe
 * optional chaining, correctly: when the notification is absent, `ready` is `undefined` and the
 * cast-then-access throws a bare `TypeError: Cannot read properties of undefined` from the line
 * AFTER the real problem, so a missing brief reads as a malformed one. Throwing here names the
 * actual failure.
 */
function briefReadyPayload(events: ReadonlyArray<{ method: string; params: unknown }>): {
  brief: string;
  findings: { identity: StandupIdentity; gaps: unknown[] };
} {
  const ready = events.find((e) => e.method === "standup.briefReady");
  if (ready === undefined) {
    throw new Error(
      `no standup.briefReady among [${events.map((e) => e.method).join(", ") || "<none>"}]`,
    );
  }
  return ready.params as {
    brief: string;
    findings: { identity: StandupIdentity; gaps: unknown[] };
  };
}

describe("emitStandupBrief identity resolution", () => {
  /** A `GitRunner` returning a fixed email, so no `git` subprocess runs in tests. */
  function gitEmail(email: string | null) {
    return async () => email;
  }

  test("refuses when no person resolves, and names the remediation", async () => {
    const db = emptyDb();
    try {
      const notified: string[] = [];
      // An empty standup would assert the author did nothing, in output meant to be pasted into
      // a channel. Refusing is the only honest answer — see `StandupIdentityUnresolvedError`.
      // `.catch`-and-inspect rather than `expect(...).rejects.toThrow(...)`: that form typechecks
      // as returning a non-promise here, so `await` on it is a no-op the compiler flags — and an
      // un-awaited rejection assertion passes whether or not the call rejects at all.
      const err = await emitStandupBrief({
        db,
        sessionId: "s-1",
        lookbackMs: DAY,
        runGit: gitEmail(null),
        osUsername: "",
        notify: (m) => notified.push(m),
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StandupIdentityUnresolvedError);
      // And it refuses BEFORE any brief work, so no notification is emitted at all — not even a
      // `standup.briefError` carrying an empty brief.
      expect(notified).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("the refusal message names both resolution routes and the config fix", async () => {
    const db = emptyDb();
    try {
      const err = await emitStandupBrief({
        db,
        sessionId: "s-1",
        lookbackMs: DAY,
        runGit: gitEmail(null),
        osUsername: "",
        notify: () => {},
      }).catch((e: unknown) => e);
      const message = err instanceof Error ? err.message : String(err);
      expect(message).toContain("ERR_STANDUP_IDENTITY_UNRESOLVED");
      expect(message).toContain("git config user.email");
      expect(message).toContain("[user] me_person_id");
      expect(message).toContain("nimbus people list");
    } finally {
      db.close();
    }
  });

  test("resolves via git email and emits standup.briefReady with findings", async () => {
    const db = emptyDb();
    try {
      db.run(`INSERT INTO person (id, display_name, canonical_email) VALUES (?, ?, ?)`, [
        ME,
        "Ada Lovelace",
        "ada@example.com",
      ]);
      insertItem(db, { id: "pr-1", type: "pr", meta: openPrMeta() });

      const events: Array<{ method: string; params: unknown }> = [];
      const { sessionId } = await emitStandupBrief({
        db,
        sessionId: "s-42",
        lookbackMs: DAY,
        runGit: gitEmail("ada@example.com"),
        notify: (method, params) => events.push({ method, params }),
      });
      expect(sessionId).toBe("s-42");

      // `emitBriefWithSynthesis` does its work without being awaited by the caller, so the
      // notification lands on a later tick. Awaiting a microtask drain rather than a timer keeps
      // this off the wall clock, which CI runs 13-18x slower.
      for (let i = 0; i < 50 && events.length === 0; i++) await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));

      const params = briefReadyPayload(events);
      expect(params.brief).toContain("# Standup");
      expect(params.findings.identity.personId).toBe(ME);
      expect(params.findings.identity.source).toBe("git");
      expect(params.findings.identity.displayName).toBe("Ada Lovelace");
    } finally {
      db.close();
    }
  });

  test("the override short-circuits git entirely and is used verbatim", async () => {
    const db = emptyDb();
    try {
      let gitCalled = false;
      const events: Array<{ method: string; params: unknown }> = [];
      await emitStandupBrief({
        db,
        sessionId: "s-7",
        lookbackMs: DAY,
        // Names no `person` row on purpose: `self-person.ts` short-circuits on the override
        // before either lookup, so a brief IS produced and its own gap note explains the
        // emptiness. Refusing here instead would make a typo in nimbus.toml indistinguishable
        // from having no identity at all.
        mePersonIdOverride: "person-typo",
        runGit: async () => {
          gitCalled = true;
          return "ada@example.com";
        },
        notify: (method, params) => events.push({ method, params }),
      });
      for (let i = 0; i < 50 && events.length === 0; i++) await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));

      expect(gitCalled).toBe(false);
      const { findings } = briefReadyPayload(events);
      expect(findings.identity.personId).toBe("person-typo");
      expect(findings.identity.source).toBe("override");
      expect(findings.identity.displayName).toBeNull();
    } finally {
      db.close();
    }
  });

  test("falls back to the OS username when git resolves nothing", async () => {
    const db = emptyDb();
    try {
      db.run(`INSERT INTO person (id, display_name, github_login) VALUES (?, ?, ?)`, [
        ME,
        "Ada Lovelace",
        "ada",
      ]);
      const events: Array<{ method: string; params: unknown }> = [];
      await emitStandupBrief({
        db,
        sessionId: "s-9",
        lookbackMs: DAY,
        runGit: gitEmail(null),
        osUsername: "ada",
        notify: (method, params) => events.push({ method, params }),
      });
      for (let i = 0; i < 50 && events.length === 0; i++) await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));

      const { findings } = briefReadyPayload(events);
      expect(findings.identity.personId).toBe(ME);
      expect(findings.identity.source).toBe("os");
    } finally {
      db.close();
    }
  });
});
