/**
 * macOS Vault recovery, Task 4: a connector whose credential another build stored is
 * `unauthenticated`, never `not_configured`; the run stops before the egress row and `sync()`.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import os from "node:os";
import { join, sep } from "node:path";
import { Glob } from "bun";
import pino from "pino";

import { stripComments } from "../../../../scripts/structure-audit/lib.ts";

import { getConnectorHealth, transitionHealth } from "../connectors/health.ts";
import { createMemoryVault, openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import { createUnreadableLedger } from "../vault/unreadable-ledger.ts";
import { connectorUnreadableDetail } from "../vault/vault-recovery-messages.ts";
import {
  CredentialUnreadableError,
  probeConnectorConfigured,
  recordingVault,
} from "./configured-probe.ts";
import { ProviderRateLimiter } from "./rate-limiter.ts";
import { SyncScheduler } from "./scheduler.ts";
import { unboundSyncCapabilities } from "./sync-capabilities.ts";
import { type SyncResult, UnauthenticatedError } from "./types.ts";

const credentialFor = () => ({ credential: "personal" as const });

function probeCtx(seed: Record<string, string> = {}, unreadable: readonly string[] = []) {
  const vault = createMemoryVault();
  const ledger = createUnreadableLedger();
  for (const key of unreadable) ledger.record(key);
  const ready = Promise.all(Object.entries(seed).map(([k, v]) => vault.set(k, v)));
  return { vault, ledger, ready, credentialFor };
}

describe("probeConnectorConfigured", () => {
  test("a configured connector returns true and marks nothing", async () => {
    const c = probeCtx({ "github.pat": "x" }, ["slack.bot_token"]);
    await c.ready;
    expect(await probeConnectorConfigured({ ...c, vaultLedger: c.ledger }, "github")).toBe(true);
    expect(c.ledger.connectors()).toEqual([]);
  });

  test("an unconfigured connector with no ledger entry returns false", async () => {
    const c = probeCtx();
    expect(await probeConnectorConfigured({ ...c, vaultLedger: c.ledger }, "github")).toBe(false);
  });

  test("without a ledger the answer is unchanged", async () => {
    const c = probeCtx();
    expect(await probeConnectorConfigured({ ...c }, "github")).toBe(false);
  });

  test("an affected connector throws UnauthenticatedError carrying M4", async () => {
    const c = probeCtx({}, ["github.pat"]);
    const err = await probeConnectorConfigured({ ...c, vaultLedger: c.ledger }, "github").catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(CredentialUnreadableError);
    expect(err).toBeInstanceOf(UnauthenticatedError);
    expect((err as CredentialUnreadableError).detail as string).toBe(
      connectorUnreadableDetail("github"),
    );
    expect((err as CredentialUnreadableError).message).toBe(connectorUnreadableDetail("github"));
    expect(c.ledger.connectors()).toEqual(["github"]);
  });

  test("the recording vault forwards probeReadable only when the inner vault has one", async () => {
    const plain = recordingVault(createMemoryVault(), []);
    expect(plain.probeReadable).toBeUndefined();
    const seen: string[] = [];
    const inner = createMemoryVault();
    inner.probeReadable = async (key) => {
      seen.push(key);
      return "unreadable";
    };
    const wrapped = recordingVault(inner, []);
    expect(await wrapped.probeReadable?.("github.pat")).toBe("unreadable");
    expect(seen).toEqual(["github.pat"]);
  });

  test("the recording vault forwards holdsNothing only when the inner vault has one", async () => {
    expect(recordingVault(createMemoryVault(), []).holdsNothing).toBeUndefined();
    const inner = createMemoryVault();
    inner.holdsNothing = async (key) => key === "a.b";
    const wrapped = recordingVault(inner, []);
    expect(await wrapped.holdsNothing?.("a.b")).toBe(true);
    expect(await wrapped.holdsNothing?.("c.d")).toBe(false);
  });

  test("a derived connector is classified by the keys its probe read", async () => {
    const c = probeCtx({}, ["aws.access_key_id"]);
    const err = await probeConnectorConfigured({ ...c, vaultLedger: c.ledger }, "athena").catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(UnauthenticatedError);
    expect(c.ledger.connectors()).toContain("athena");
  });

  test("an unaffected connector behaves as before", async () => {
    const c = probeCtx({}, ["github.pat"]);
    expect(await probeConnectorConfigured({ ...c, vaultLedger: c.ledger }, "slack")).toBe(false);
    expect(c.ledger.connectors()).toEqual([]);
  });
});

function build(unreadable: readonly string[]) {
  const db = openMemoryIndexDatabase();
  const ledger = createUnreadableLedger();
  for (const key of unreadable) ledger.record(key);
  const vault = createMemoryVault();
  const egress: string[] = [];
  const notes: string[] = [];
  let syncCalls = 0;
  const sched = new SyncScheduler(
    {
      ...unboundSyncCapabilities(),
      db,
      vault,
      vaultLedger: ledger,
      logger: pino({ level: "silent" }),
      rateLimiter: new ProviderRateLimiter(),
      sandboxCwd: os.tmpdir(),
      credentialFor,
      runTeamList: async () => [],
      depth: "full",
    },
    {},
    {
      isOnline: async () => true,
      appendSyncEgress: (row) => {
        egress.push(row.destination);
      },
      notify: async (title) => {
        notes.push(title);
      },
    },
  );
  const register = (serviceId: string) =>
    sched.register({
      serviceId,
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      async sync(): Promise<SyncResult> {
        syncCalls += 1;
        return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      },
    });
  return { db, sched, vault, egress, notes, register, syncCalls: () => syncCalls };
}

describe("the scheduler records an unreadable credential as unauthenticated", () => {
  test("a forced run: unauthenticated with M4, no sync(), no egress row", async () => {
    const t = build(["github.pat"]);
    t.register("github");
    await t.sched.forceSync("github").catch(() => undefined);
    const h = getConnectorHealth(t.db, "github");
    expect(h.state).toBe("unauthenticated");
    expect(h.lastError).toBe(connectorUnreadableDetail("github"));
    expect(t.syncCalls()).toBe(0);
    expect(t.egress).toEqual([]);
    await t.sched.stop();
    t.db.close();
  });

  test("a row that said not_configured ends unauthenticated and is not run again", async () => {
    const t = build(["github.pat"]);
    t.register("github");
    transitionHealth(t.db, "github", { type: "not_configured" });
    await t.sched.forceSync("github").catch(() => undefined);
    expect(getConnectorHealth(t.db, "github").state).toBe("unauthenticated");
    // A control connector that IS configured: its sync proves the started scheduler ran a tick.
    await t.vault.set("linear.api_key", "k");
    const ran = Promise.withResolvers<void>();
    t.sched.register({
      serviceId: "linear",
      defaultIntervalMs: 60_000,
      initialSyncDepthDays: 30,
      async sync(): Promise<SyncResult> {
        ran.resolve();
        return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      },
    });
    t.sched.start();
    await ran.promise;
    await t.sched.stop();
    expect(t.syncCalls()).toBe(0);
    expect(t.notes).toEqual(["Nimbus connector lost authentication"]);
    t.db.close();
  });

  test("a connector whose keys are merely absent is still not_configured", async () => {
    const t = build([]);
    t.register("github");
    await t.sched.forceSync("github");
    expect(getConnectorHealth(t.db, "github").state).toBe("not_configured");
    expect(t.syncCalls()).toBe(0);
    expect(t.egress).toEqual([]);
    await t.sched.stop();
    t.db.close();
  });
});

/**
 * The three spellings the producer (`sync/configured-probe.ts`) uses to make an `unauthenticated`
 * event that sets `configured = 1`. It must contain each of them.
 */
const ONE_PRODUCER_NEEDLES = [
  "new CredentialUnreadableError(",
  "as CredentialUnreadableDetail",
  "credentialUnreadable:",
] as const;

/**
 * Every way to make one, each allowed only in the producer: the three above, the angle-bracket
 * cast, and a subclass (whose `super(...)` would mint a detail without naming `new`). Matched on
 * comment-stripped source, whitespace-tolerant; reported by its label.
 */
const FORBIDDEN_ELSEWHERE: ReadonlyArray<readonly [label: string, pattern: RegExp]> = [
  ["new CredentialUnreadableError(", /\bnew\s+CredentialUnreadableError\s*\(/],
  ["as CredentialUnreadableDetail", /\bas\s+CredentialUnreadableDetail\b/],
  // As an object key only (after `{` or `,`), so health.ts's `? event.credentialUnreadable :` read
  // and its `credentialUnreadable?:` type member do not count; the shorthand form is caught too.
  ["credentialUnreadable:", /[{,]\s*credentialUnreadable\s*(?::|[,}])/],
  ["<CredentialUnreadableDetail>", /<\s*CredentialUnreadableDetail\s*>/],
  ["extends CredentialUnreadableError", /\bextends\s+CredentialUnreadableError\b/],
];
const PRODUCER = "sync/configured-probe.ts";

function producerViolations(files: ReadonlyMap<string, string>): string[] {
  const out: string[] = [];
  for (const [rel, source] of files) {
    if (rel === PRODUCER) continue;
    const src = stripComments(source);
    for (const [label, pattern] of FORBIDDEN_ELSEWHERE) {
      if (pattern.test(src)) out.push(`${rel}: ${label}`);
    }
  }
  return out.sort();
}

describe("the M4 detail that flips configured = 1 has one producer", () => {
  test("no non-test gateway file but configured-probe.ts makes one", () => {
    const srcDir = join(import.meta.dir, "..");
    const files = new Map<string, string>();
    for (const rel of new Glob("**/*.ts").scanSync(srcDir)) {
      const posix = rel.split(sep).join("/");
      if (posix.endsWith(".test.ts")) continue;
      files.set(posix, readFileSync(join(srcDir, rel), "utf8"));
    }
    expect(files.has(PRODUCER)).toBe(true);
    for (const needle of ONE_PRODUCER_NEEDLES) {
      expect(stripComments(files.get(PRODUCER) ?? "")).toContain(needle);
    }
    expect(producerViolations(files)).toEqual([]);
  });

  test("the check can fail", () => {
    const files = new Map([
      [PRODUCER, "throw new CredentialUnreadableError(id);"],
      ["connectors/x-sync.ts", 'throw new CredentialUnreadableError("x");'],
      ["connectors/y-sync.ts", "const d = text as CredentialUnreadableDetail;"],
      ["connectors/z-sync.ts", 'emit({ type: "unauthenticated", credentialUnreadable: d });'],
      ["connectors/ok.ts", "// new CredentialUnreadableError( in a comment"],
      ["connectors/a-sync.ts", "const d = <CredentialUnreadableDetail>text;"],
      ["connectors/b-sync.ts", "class Mine extends CredentialUnreadableError {}"],
      ["connectors/c-sync.ts", "const d = < CredentialUnreadableDetail >text;"],
      ["connectors/d-sync.ts", 'emit({ type: "unauthenticated", credentialUnreadable });'],
      ["connectors/e-sync.ts", "const v = e.type === 'u' ? e.credentialUnreadable : undefined;"],
    ]);
    expect(producerViolations(files)).toEqual([
      "connectors/a-sync.ts: <CredentialUnreadableDetail>",
      "connectors/b-sync.ts: extends CredentialUnreadableError",
      "connectors/c-sync.ts: <CredentialUnreadableDetail>",
      "connectors/d-sync.ts: credentialUnreadable:",
      "connectors/x-sync.ts: new CredentialUnreadableError(",
      "connectors/y-sync.ts: as CredentialUnreadableDetail",
      "connectors/z-sync.ts: credentialUnreadable:",
    ]);
  });
});
