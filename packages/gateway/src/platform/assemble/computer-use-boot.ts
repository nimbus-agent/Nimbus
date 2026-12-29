// Computer use's part of the gateway's start (I35): the gate's deps per connection, the model's binding to
// an open session, the snapshot retention, and the two approval prompts, which go to one connection only.

import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Logger } from "pino";
import { cuActionConsent, cuEnvelopeConsent } from "../../computer-use/cu-consent-broker.ts";
import { type CuGateDeps, type CuRunDeps, liveSessionLane } from "../../computer-use/cu-gate.ts";
import { openBrowserLane } from "../../computer-use/cu-lanes/browser.ts";
import {
  assertBrowserLaunchPolicy,
  buildChromiumLaunchPolicy,
} from "../../computer-use/cu-lanes/browser-launch.ts";
import { resolveChromiumPath } from "../../computer-use/cu-lanes/chromium-path.ts";
import { openTerminalLane } from "../../computer-use/cu-lanes/terminal.ts";
import {
  assertTerminalLaunchable,
  buildTerminalLaunchPolicy,
} from "../../computer-use/cu-lanes/terminal-launch.ts";
import {
  type CuShell,
  DEFAULT_SHELL_ID,
  resolveShellById,
} from "../../computer-use/cu-lanes/terminal-shells.ts";
import { startCuSnapshotRetention } from "../../computer-use/cu-snapshot-retention.ts";
import {
  loadNimbusComputerUseFromConfigDir,
  type NimbusComputerUseToml,
} from "../../config/nimbus-toml.ts";
import type { ComputerUseBinding } from "../../engine/agent-request-context.ts";
import type { createIpcServer } from "../../ipc/index.ts";
import type { PolicyGate } from "../../policy/policy-gate.ts";
import { OWNER_PROMPT_TIMEOUT_MS } from "../../util/owner-prompt-timeout.ts";
import type { PlatformPaths } from "../paths.ts";
import type { SandboxRunner } from "../sandbox/sandbox-runner.ts";
import { reconcileOrphanedCuSessionsOrWarn } from "./boot-misc.ts";
import { asBroadcastParams } from "./broadcast-params.ts";

export interface ComputerUseBoot {
  /** The model's binding for one turn: an open session of this process, with run deps only. */
  readonly computerUseFor: (sessionId: string) => ComputerUseBinding | undefined;
  /** A connection went away: the prompts it was asked are settled as unanswered (OR-MCU-2). */
  onClientDisconnected(clientId: string): void;
  /** The IPC server exists: the prompts reach the connection that asked. */
  bindIpc(ipc: Pick<ReturnType<typeof createIpcServer>, "notify">): void;
}

export function bootComputerUse(args: {
  readonly db: Database;
  readonly paths: PlatformPaths;
  readonly policyGate: Pick<PolicyGate, "enforced">;
  readonly sandboxRunner: SandboxRunner;
  readonly syncLogger: Logger;
  readonly ipcOpts: Pick<Parameters<typeof createIpcServer>[0], "computerRpcCtx">;
  readonly sidecarStops: Array<() => void>;
}): ComputerUseBoot {
  const { db, paths, policyGate, sandboxRunner, syncLogger, ipcOpts, sidecarStops } = args;
  // I35 (S2 slice 2): the computer-use surface. DEFAULT OFF — `enabled` and `allowed_lanes` are
  // read from `[computer_use]`, and the gate refuses before consent when either is empty, so wiring
  // the ctx unconditionally enables nothing. The org-policy half is read LAZILY through
  // `policyGate.enforced()` rather than snapshotted, so a policy installed after boot tightens the
  // next session rather than the next restart.
  //
  // `resolveBrowserPath`/`buildLaunchPolicy`/`assertLaunchable`/`openLane` are the four `CuGateDeps`
  // seams the browser driver owns, and THIS IS THE ONLY FILE THAT SUPPLIES THEM (static rule
  // D26(c) confines `openBrowserLane` to this file plus its own definition, the same shape D22(f)
  // uses for `wrapLedgeredEmbedder`). Injecting them rather than importing the driver into
  // `cu-gate.ts` is what keeps the gate testable with no browser installed and clear of the
  // D26(b) driver-capability confinement.
  //
  // `[computer_use] browser_profile_dir` defaults to the EMPTY string, meaning "use
  // `<configDir>/computer-use/profile`" (spec § 9). That default is resolved HERE, at the one layer
  // that knows `configDir`, and never inside the gate: `assertBrowserLaunchPolicy` refuses an empty
  // or relative profile directory outright, because Chromium with no `--user-data-dir` runs against
  // the OWNER'S REAL PROFILE — their cookies, sessions and history. An unresolved default must fail
  // the launch assertion, not fall back to something plausible.
  const computerUseCfg = loadNimbusComputerUseFromConfigDir(paths.configDir);
  const cuBrowserProfileDir =
    computerUseCfg.browserProfileDir === ""
      ? join(paths.configDir, "computer-use", "profile")
      : computerUseCfg.browserProfileDir;
  const cuConfig: NimbusComputerUseToml = {
    ...computerUseCfg,
    browserProfileDir: cuBrowserProfileDir,
  };

  // Reconcile `cu_session` rows orphaned by a previous gateway process, BEFORE any session of this
  // one can be opened (see `cu-boot-reconcile.ts`): the durable table survives a restart and the
  // gate's in-memory `liveSessions` map does not, so without this they disagree permanently — a
  // session shows open forever, `sessionClose` answers `not_found`, and the CLI's watch loop never
  // exits. Best-effort, matching `appendBootMarkerOrWarn`: a bookkeeping failure must not abort
  // gateway startup, and staying silent about it is what would make it a bug rather than an event.
  reconcileOrphanedCuSessionsOrWarn(db, syncLogger);

  // I35 (OR-MCU-2): the gate deps are built PER CONNECTION, so the envelope prompt goes to the
  // connection that OPENS a session, and every action prompt of that session to the same connection
  // (the gate reads it from the session's open-time deps), and to no other. A fresh object per call
  // keeps the `enforced` getter live (a spread would snapshot it).
  const cuGateDepsFor = (clientId: string): CuGateDeps => ({
    config: cuConfig,
    get enforced() {
      return policyGate.enforced();
    },
    db,
    now: () => Date.now(),
    newId: () => randomUUID(),
    lanes: {
      browser: {
        resolveBrowserPath: resolveChromiumPath,
        buildLaunchPolicy: buildChromiumLaunchPolicy,
        assertLaunchable: assertBrowserLaunchPolicy,
        openLane: (opts) => openBrowserLane(opts),
      },
      // THE ONLY PRODUCTION SITE that may name `openTerminalLane` (static rule D26(c)). Injecting
      // it rather than importing the driver into `cu-gate.ts` is what keeps the gate testable with
      // no shell present and clear of the driver-capability confinement.
      terminal: {
        defaultShellId: DEFAULT_SHELL_ID,
        resolveShellPath: (shellId) => {
          let shell: CuShell;
          try {
            shell = resolveShellById(shellId);
          } catch {
            // `CuShellError("ERR_CU_UNKNOWN_SHELL")`, converted to a STATUS rather than allowed
            // to propagate: this seam's contract is to report what it found, and a throw crossing
            // into the gate would be flattened to `ERR_CU_FAILED` by its outer catch.
            return { status: "unknown_shell" };
          }
          const shellPath = shell.detect();
          return shellPath === null
            ? { status: "not_installed" }
            : { status: "ok", shellPath, argv: shell.argv(), envOverlay: shell.envOverlay() };
        },
        buildLaunchPolicy: ({ sessionId, shellId, shellPath, cwd }) =>
          buildTerminalLaunchPolicy({
            sessionId,
            shell: resolveShellById(shellId),
            shellPath,
            cwd,
          }),
        // Reuses the runner the gateway's start constructed rather than probing again:
        // `createSandboxRunner` synchronously spawns the Windows helper with `--check-caps`
        // (creating and deleting a throwaway AppContainer profile), and a second call pays that
        // cost for an answer that cannot differ within one process.
        assertLaunchable: assertTerminalLaunchable(sandboxRunner),
        openLane: (opts) => openTerminalLane(opts),
      },
    },
    // `CuGateDeps.requestApproval` takes the UNION of the two approval-input shapes; routed on
    // the `promptKind` DISCRIMINANT. This used to probe `"seq" in input` — a structural property
    // standing in for a tagged union, sound only because `seq` happened to exist on one shape and
    // not the other. Adding a `seq` to the envelope input would have silently routed every
    // session-open prompt to the ACTION broker, whose renderer draws a different prompt entirely:
    // the owner would be asked to approve "a browser action" while the origin lists and budgets
    // they were actually granting went unshown. `switch` on a literal makes a third prompt kind a
    // compile error here instead.
    requestApproval: (input) => {
      const ttlMs = OWNER_PROMPT_TIMEOUT_MS;
      switch (input.promptKind) {
        case "envelope":
          return cuEnvelopeConsent.requestVerdictFor(clientId, input, ttlMs);
        case "action":
          return cuActionConsent.requestVerdictFor(clientId, input, ttlMs);
        default: {
          const exhaustive: never = input;
          throw new Error(`unrecognised computer-use approval kind: ${String(exhaustive)}`);
        }
      }
    },
  });
  ipcOpts.computerRpcCtx = {
    envelopeConsent: cuEnvelopeConsent,
    actionConsent: cuActionConsent,
    gateDepsFor: cuGateDepsFor,
  };
  // I35 (OR-MCU-1): the model may drive only a session the owner opened and THIS process holds
  // open. Its RUN deps carry no lane spawner (the tool layer never gets `CuGateDeps`), and every
  // action prompt still goes to the connection that opened the session (OR-MCU-2), never to the
  // ask turn; the turn's own channel answers nothing.
  const computerUseFor = (sessionId: string): ComputerUseBinding | undefined => {
    if (!cuConfig.enabled) return undefined;
    const lane = liveSessionLane(sessionId);
    if (lane === undefined) return undefined;
    const runDeps: CuRunDeps = {
      config: cuConfig,
      get enforced() {
        return policyGate.enforced();
      },
      db,
      // Never asked: `runAction` prompts through the session's open-time channel.
      requestApproval: async () => false,
    };
    return { session: { sessionId, lane }, gateDeps: runDeps };
  };

  // Snapshot retention (Task 15, spec § 8.4): the same daily-cadence sidecar shape as
  // `startToolCallLogRetention`, driven by `[computer_use] snapshot_retention_days`. NULLs
  // `dom_before`/`dom_after` on `cu_action` rows past the window; the row itself and its
  // `audit_log` decision are permanent. Deliberately NOT routed through `egress.prune` (I29) —
  // `cu_action` is not the egress ledger and gets its own, unchained prune.
  const cuSnapshotRetention = startCuSnapshotRetention(db, {
    retentionDays: computerUseCfg.snapshotRetentionDays,
  });
  sidecarStops.push(() => cuSnapshotRetention.stop());

  return {
    computerUseFor,
    onClientDisconnected: (clientId) => {
      cuEnvelopeConsent.onClientDisconnect(clientId);
      cuActionConsent.onClientDisconnect(clientId);
    },
    bindIpc: (ipc) => {
      // I35 (S2 slice 2): the computer-use approval prompts (session-open envelope + per-action), answered
      // through computer.approvalRespond. UNCONDITIONAL for the same reason as share/exec
      // (`platform/assemble.ts`). OR-MCU-2: UNICAST to the asking connection only, never a broadcast.
      cuEnvelopeConsent.setUnicast((clientId, method, params) =>
        ipc.notify(clientId, method, asBroadcastParams(params)),
      );
      cuActionConsent.setUnicast((clientId, method, params) =>
        ipc.notify(clientId, method, asBroadcastParams(params)),
      );
    },
  };
}
