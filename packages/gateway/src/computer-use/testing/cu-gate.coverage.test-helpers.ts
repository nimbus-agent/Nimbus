import { Database } from "bun:sqlite";
import { afterEach, expect } from "bun:test";
import { type CuLane, DEFAULT_NIMBUS_COMPUTER_USE_TOML } from "../../config/nimbus-toml.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import type { CuActionApprovalInput, CuEnvelopeApprovalInput } from "../cu-consent-broker.ts";
import { type CuGateDeps, closeSession, runAction } from "../cu-gate.ts";
import type { BrowserLane, ObservedNode, TerminalLane } from "../cu-types.ts";

export type ApprovalInput = CuEnvelopeApprovalInput | CuActionApprovalInput;

export const ORIGIN = "https://example.com";

/**
 * Values a third-party driver can throw that are NOT `Error`s. Typed `unknown` on purpose: the gate
 * receives every seam failure as `unknown`, and these are what its `String(e)` and code-fallback
 * branches exist for.
 */
export const PLAIN_OBJECT_THROW: unknown = Object.freeze({
  toString: () => "driver threw a plain object",
});

export const SUBMIT_BUTTON: ObservedNode = {
  tagName: "BUTTON",
  type: null,
  inFormWithPassword: false,
  inForm: false,
  isSubmitControl: true,
  hrefScheme: null,
  hrefOrigin: null,
  accessibleName: "Submit",
};

export interface FakeBrowserOptions {
  readonly node?: ObservedNode;
  /** `undefined` means the default origin; `null` is a page with no origin (about:blank). */
  readonly currentOrigin?: string | null;
  readonly isAlive?: () => boolean;
  readonly onObserve?: () => void | Promise<void>;
  readonly onDomSnapshot?: (call: number) => void;
  readonly observeThrows?: unknown;
  readonly clickThrows?: unknown;
}

/** A `BrowserLane` that records every call it receives, in order, into `calls`. */
export function fakeBrowser(calls: string[], o: FakeBrowserOptions = {}): BrowserLane {
  let snapshots = 0;
  return {
    observe: async (selector) => {
      calls.push(`observe:${selector}`);
      if (o.observeThrows !== undefined) throw o.observeThrows;
      await o.onObserve?.();
      return o.node ?? SUBMIT_BUTTON;
    },
    currentOrigin: () => (o.currentOrigin === undefined ? ORIGIN : o.currentOrigin),
    click: async (selector) => {
      calls.push(`click:${selector}`);
      if (o.clickThrows !== undefined) throw o.clickThrows;
    },
    type: async (selector, text) => {
      calls.push(`type:${selector}:${text}`);
    },
    navigate: async (url) => {
      calls.push(`navigate:${url}`);
    },
    readText: async () => {
      calls.push("readText");
      return "page text";
    },
    domSnapshot: async () => {
      snapshots += 1;
      calls.push(`domSnapshot:${snapshots}`);
      o.onDomSnapshot?.(snapshots);
      return "<html></html>";
    },
    screenshot: async () => {
      calls.push("screenshot");
      return new Uint8Array([1, 2, 3]);
    },
    isAlive: () => o.isAlive?.() ?? true,
    close: async () => {
      calls.push("close");
    },
  };
}

export interface FakeTerminalOptions {
  readonly isAlive?: () => boolean;
  /**
   * Called with the 1-based write number after the attempt is recorded; whatever it returns other
   * than `undefined` is THROWN instead of returning output.
   */
  readonly onWrite?: (call: number) => unknown;
}

/** A `TerminalLane` whose `writes` array is exactly what reached the "shell". */
export function fakeTerminal(
  calls: string[],
  o: FakeTerminalOptions = {},
): TerminalLane & { readonly writes: string[] } {
  const writes: string[] = [];
  let attempts = 0;
  return {
    writes,
    write: async (bytes) => {
      attempts += 1;
      calls.push(`write:${bytes}`);
      const failure = o.onWrite?.(attempts);
      if (failure !== undefined) throw failure;
      writes.push(bytes);
      return { output: `out:${bytes}`, settled: "quiet", truncated: false };
    },
    isAlive: () => o.isAlive?.() ?? true,
    close: async () => {
      calls.push("close");
    },
  };
}

export interface Harness {
  readonly deps: CuGateDeps;
  readonly db: Database;
  readonly calls: string[];
  readonly prompts: ApprovalInput[];
}

export interface AuditRow {
  readonly hitl_status: string;
  readonly payload: Record<string, unknown>;
}

export function auditRows(
  db: Database,
  actionType: "computer.session" | "computer.action",
): AuditRow[] {
  return db
    .query<{ hitl_status: string; action_json: string }, [string]>(
      "SELECT hitl_status, action_json FROM audit_log WHERE action_type = ? ORDER BY id",
    )
    .all(actionType)
    .map((r) => ({
      hitl_status: r.hitl_status,
      payload: JSON.parse(r.action_json) as Record<string, unknown>,
    }));
}

export function sessionRow(
  db: Database,
  sessionId: string,
): { closed_at: number | null; close_reason: string | null; tainted_at: number | null } | null {
  return db
    .query<
      { closed_at: number | null; close_reason: string | null; tainted_at: number | null },
      [string]
    >("SELECT closed_at, close_reason, tainted_at FROM cu_session WHERE id = ?")
    .get(sessionId);
}

export async function expectNoLiveSession(sessionId: string, deps: CuGateDeps): Promise<void> {
  let caught: unknown;
  try {
    await runAction({ sessionId, kind: "read" }, deps);
  } catch (e) {
    caught = e;
  }
  expect((caught as { code?: unknown } | undefined)?.code).toBe("ERR_CU_NO_SESSION");
}

let idSeq = 0;

export function uniqueId(tag: string): string {
  idSeq += 1;
  return `cu-gate-cov-${tag}-${idSeq}`;
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupCuGateCoverageTests() {
  const openDbs: Database[] = [];

  /** Sessions this file opened; closed after each test so none outlives it in the shared map. */
  const openedSessions: Array<{ readonly id: string; readonly deps: CuGateDeps }> = [];

  afterEach(async () => {
    // Best-effort and BEFORE the DBs close: a session the test already ended is simply not found,
    // and a cleanup failure must not replace the test's own result.
    for (const s of openedSessions.splice(0)) {
      await closeSession(s.id, s.deps).catch(() => undefined);
    }
    for (const db of openDbs.splice(0)) db.close();
  });

  function harness(
    o: {
      readonly sessionId?: string;
      readonly allowedLanes?: CuLane[];
      readonly browser?: FakeBrowserOptions;
      readonly terminal?: FakeTerminalOptions;
      readonly approve?: (input: ApprovalInput) => boolean | Promise<boolean>;
      readonly now?: () => number;
      readonly mutate?: (deps: CuGateDeps) => CuGateDeps;
    } = {},
  ): Harness & { readonly terminal: ReturnType<typeof fakeTerminal> } {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 57);
    openDbs.push(db);
    const calls: string[] = [];
    const prompts: ApprovalInput[] = [];
    const terminal = fakeTerminal(calls, o.terminal);
    const sessionId = o.sessionId ?? uniqueId("s");
    const base: CuGateDeps = {
      config: {
        ...DEFAULT_NIMBUS_COMPUTER_USE_TOML,
        enabled: true,
        allowedLanes: o.allowedLanes ?? ["browser", "terminal"],
      },
      enforced: { capabilitiesDisabled: new Set<string>() },
      requestApproval: async (input) => {
        prompts.push(input);
        return o.approve === undefined ? true : await o.approve(input);
      },
      lanes: {
        browser: {
          resolveBrowserPath: () => "/fake/chrome",
          buildLaunchPolicy: ({ profileDir }) => ({
            profileDir: profileDir === "" ? "/fake/profile" : profileDir,
            argv: ["--headless=new", "--remote-debugging-port=0", "--user-data-dir=/fake/profile"],
          }),
          assertLaunchable: () => null,
          openLane: async () => fakeBrowser(calls, o.browser),
        },
        terminal: {
          defaultShellId: "sh",
          resolveShellPath: () => ({
            status: "ok",
            shellPath: "/fake/sh",
            argv: ["-s"],
            envOverlay: {},
          }),
          buildLaunchPolicy: ({ sessionId: sid, shellId, shellPath, cwd }) => ({
            shellId,
            shellPath,
            argv: ["-s"],
            cwd,
            envOverlay: {},
            policy: {
              id: `cu-terminal-${sid}`,
              permissions: { network: [], filesystem: { read: [cwd], write: [cwd] } },
            },
          }),
          assertLaunchable: () => null,
          openLane: async () => terminal,
        },
      },
      db,
      now: o.now ?? (() => 1000),
      newId: () => sessionId,
    };
    const deps = o.mutate === undefined ? base : o.mutate(base);
    return { deps, db, calls, prompts, terminal };
  }

  return { openedSessions, harness };
}
