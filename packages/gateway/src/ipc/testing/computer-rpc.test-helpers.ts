import { Database } from "bun:sqlite";
import { afterEach } from "bun:test";
import {
  CuActionConsentBroker,
  CuEnvelopeConsentBroker,
} from "../../computer-use/cu-consent-broker.ts";
import type { CuGateDeps } from "../../computer-use/cu-gate.ts";
import { DEFAULT_NIMBUS_COMPUTER_USE_TOML } from "../../config/nimbus-toml.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { type ComputerRpcCtx, dispatchComputerRpc } from "../computer-rpc.ts";

/**
 * Override BROWSER seams on an existing `gateDeps` without respelling the whole nested `lanes`
 * object. The seams are nested on `CuGateDeps` (one group per lane); these fixtures each differ in
 * one seam, and spreading by hand at every site would bury that one line.
 */
/**
 * The fixture a test builds: one connection's gate deps plus the two brokers. `dispatch` serves it
 * as the per-connection ctx the transport now takes (I35, OR-MCU-2), calling as connection `c1`.
 */
export interface FixtureCtx {
  readonly gateDeps: CuGateDeps;
  readonly envelopeConsent: CuEnvelopeConsentBroker;
  readonly actionConsent: CuActionConsentBroker;
}

export const CLIENT = "c1";

function rpcCtxOf(fx: FixtureCtx): ComputerRpcCtx {
  return {
    envelopeConsent: fx.envelopeConsent,
    actionConsent: fx.actionConsent,
    gateDepsFor: () => fx.gateDeps,
  };
}

export function dispatch(method: string, params: unknown, fx: FixtureCtx, clientId = CLIENT) {
  return dispatchComputerRpc(method, params, rpcCtxOf(fx), { clientId, kind: "cli" });
}

export function withBrowserSeams(
  gateDeps: CuGateDeps,
  over: Partial<CuGateDeps["lanes"]["browser"]>,
): CuGateDeps["lanes"] {
  return { ...gateDeps.lanes, browser: { ...gateDeps.lanes.browser, ...over } };
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupComputerRpcTests() {
  const brokers: Array<CuEnvelopeConsentBroker | CuActionConsentBroker> = [];

  // Pending approvals hold live, ref'd TTL timers; clear them so none outlives its test. One left
  // pending does not stop `bun test` from exiting, but it keeps the event loop alive for every later
  // test in the process, which can hide the Windows hang testing/hold-event-loop.ts describes.
  afterEach(() => {
    for (const b of brokers.splice(0)) b.clear();
  });

  function makeCtx(over: Partial<CuGateDeps> = {}): FixtureCtx {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 57);
    const envelopeConsent = new CuEnvelopeConsentBroker();
    const actionConsent = new CuActionConsentBroker();
    brokers.push(envelopeConsent, actionConsent);
    return {
      envelopeConsent,
      actionConsent,
      gateDeps: {
        config: { ...DEFAULT_NIMBUS_COMPUTER_USE_TOML, enabled: true, allowedLanes: ["browser"] },
        enforced: { capabilitiesDisabled: new Set<string>() },
        lanes: {
          browser: {
            resolveBrowserPath: () => null,
            buildLaunchPolicy: ({ profileDir }: { profileDir: string }) => ({
              profileDir: profileDir === "" ? "/fake/profile" : profileDir,
              argv: ["--user-data-dir=/fake/profile"],
            }),
            assertLaunchable: () => null,
            openLane: () => {
              throw new Error("openLane should not be reached in these tests");
            },
          },
          // The terminal seams are REQUIRED on `CuGateDeps` — a gate that could not drive a lane
          // cannot be constructed — so every fixture supplies them even where no test opens one.
          terminal: {
            defaultShellId: "sh",
            resolveShellPath: () => ({
              status: "ok" as const,
              shellPath: "/fake/sh",
              argv: ["-s"],
              envOverlay: {},
            }),
            buildLaunchPolicy: ({
              sessionId,
              shellId,
              shellPath,
              cwd,
            }: {
              sessionId: string;
              shellId: string;
              shellPath: string;
              cwd: string;
            }) => ({
              shellId,
              shellPath,
              argv: ["-s"],
              cwd,
              envOverlay: {},
              policy: {
                id: `cu-terminal-${sessionId}`,
                permissions: { network: [], filesystem: { read: [cwd], write: [cwd] } },
              },
            }),
            assertLaunchable: () => null,
            openLane: () => {
              throw new Error("the terminal lane is not exercised by this fixture");
            },
          },
        },
        db,
        now: () => 1_700_000_000_000,
        newId: () => "s1",
        requestApproval: (input) =>
          input.promptKind === "action"
            ? actionConsent.requestFor(CLIENT, input, 5_000)
            : envelopeConsent.requestFor(CLIENT, input, 5_000),
        ...over,
      },
    };
  }

  return { makeCtx };
}
