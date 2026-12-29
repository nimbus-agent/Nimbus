// The incident engine's part of the gateway's start (Phase 10, I57): the passes that need no connector
// mesh, and later the owner's `incident.*` context with remediation, runbooks and the live read.

import type { Database } from "bun:sqlite";
import type { Logger } from "pino";
import { loadNimbusFilesystemRootsFromConfigDir } from "../../config/filesystem-toml.ts";
import { loadNimbusIncidentPredictFromConfigDir } from "../../config/incident-predict-toml.ts";
import { loadNimbusIncidentFromConfigDir } from "../../config/incident-toml.ts";
import { loadNimbusServiceConfigsFromConfigDir } from "../../config/nimbus-toml.ts";
import { loadDependsOnMap, loadServiceBindings } from "../../config/service-configs.ts";
import { startAlertDecisions } from "../../incident/alert-decision-timer.ts";
import type { IncidentEngine } from "../../incident/incident-engine.ts";
import { startIncidentRetention } from "../../incident/incident-retention.ts";
import { startPredictScheduler } from "../../incident/predict-pass.ts";
import { createRemediation, type MakeExecutor } from "../../incident/remediation.ts";
import { servicesOfClass } from "../../incident/trigger-sources.ts";
import { gitAwareRootPaths, loadRegisteredRoots } from "../../index/registered-roots-store.ts";
import { createLiveInvestigator } from "../../investigation/investigation-live.ts";
import { emitGatewayEvent } from "../../ipc/gateway-events.ts";
import type { createIpcServer } from "../../ipc/index.ts";
import type { OncallPushRuntime } from "../../oncall-push/push-runtime.ts";
import { createRunbooks } from "../../runbook/runbook-run.ts";
import { showIgnoringFailure } from "../notifications/notifications-runtime.ts";
import type { PlatformPaths } from "../paths.ts";
import type { NotificationService } from "../types.ts";
import { loadDependsOnMapOrEmpty } from "./boot-misc.ts";

/** Before the mesh: the record retention (IC3) and the predictions (IC8), each with its stop. */
export function startIncidentSidecars(args: {
  readonly db: Database;
  readonly paths: PlatformPaths;
  readonly notifications: NotificationService;
  readonly syncLogger: Pick<Logger, "warn">;
  readonly sidecarStops: Array<() => void>;
}): void {
  const { db, paths, notifications, syncLogger, sidecarStops } = args;
  // Incident record retention (IC3): `[incident] retention_days`, re-read per tick; a pruned record takes its pushed briefs.
  const incidentRetention = startIncidentRetention(db, {
    retentionDays: () => loadNimbusIncidentFromConfigDir(paths.configDir).retentionDays,
    onError: (err) => syncLogger.warn({ err }, "incident record retention pass failed"),
  });
  sidecarStops.push(() => incidentRetention.stop());

  // Incident predictions (Phase 10 IC8, I57 (a), D-IC-5): the expectation radar and the index anomaly baseline,
  // every 15 minutes and once at boot. Reads the local index and writes only its own findings; its only outward
  // effects are a counts-only toast (none on a demo gateway, I41) and the `incident.finding` event.
  const incidentPredict = startPredictScheduler({
    db,
    config: () => loadNimbusIncidentPredictFromConfigDir(paths.configDir),
    serviceConfigs: () => loadNimbusServiceConfigsFromConfigDir(paths.configDir),
    nowMs: Date.now,
    ...(paths.demo === true
      ? {}
      : {
          notify: (title: string, body: string) => {
            void showIgnoringFailure(notifications, title, body);
          },
        }),
    emit: (p) => emitGatewayEvent("incident.finding", { ...p }),
    onError: (err) => syncLogger.warn({ err }, "incident predict pass failed"),
  });
  sidecarStops.push(() => incidentPredict.stop());
}

/**
 * After the mesh: `incident.*` on the IPC options, the on-call push's top proposal, and the timer that decides
 * about the alerts of monitoring tools.
 */
export function bootIncident(args: {
  readonly db: Database;
  readonly paths: PlatformPaths;
  readonly ipcOpts: Pick<
    Parameters<typeof createIpcServer>[0],
    "incidentRpcCtx" | "investigationLive"
  >;
  readonly incidentEngine: IncidentEngine;
  readonly oncallPush: Pick<OncallPushRuntime, "bindTopProposal" | "trigger">;
  readonly sidecarStops: Array<() => void>;
}): {
  /** Hands the remediation, the runbooks and the live read their one executor factory. */
  readonly bindIncidentExecutor: (make: MakeExecutor) => void;
} {
  const { db, paths, ipcOpts, incidentEngine, oncallPush, sidecarStops } = args;
  // A record that a step opens reaches the on-call push without waiting for the next sync, when the owner lists
  // the tool under `[oncall.push] sources`; otherwise the push returns at once.
  const decide = async (): Promise<void> => {
    await incidentEngine.decide();
    for (const service of servicesOfClass("monitoring")) oncallPush.trigger(service);
  };
  sidecarStops.push(startAlertDecisions({ decide }));
  // Incident records (IC3): cli/ui connections only, LAN-forbidden (I5), not Tauri-exposed (I7). The remediation's
  // executor factory (IC5a) is bound by `gateway-main.ts`; unbound (a demo, I41), it refuses.
  let incidentExecutorFactory: MakeExecutor | undefined;
  const incidentExecutor: MakeExecutor = (o) => {
    if (incidentExecutorFactory === undefined) throw new Error("no remediation executor");
    return incidentExecutorFactory(o);
  };
  const remediation = createRemediation({
    db,
    makeExecutor: incidentExecutor,
    ready: () => incidentExecutorFactory !== undefined,
    bindingsFor: (service) => loadServiceBindings(paths.configDir, service),
    // A malformed block degrades to an empty blast radius here (the listing must still work).
    dependsOn: () => loadDependsOnMapOrEmpty(paths.configDir),
  });
  // IC6: the owner's runbooks (the TOML files under `<configDir>/runbooks`), run one step at a time on the SAME executor
  // factory as remediation (human-only consent on the asking connection, no delegation, no standing rule).
  const runbooks = createRunbooks({
    db,
    makeExecutor: incidentExecutor,
    ready: () => incidentExecutorFactory !== undefined,
    configDir: () => paths.configDir,
    bindingsFor: (service) => loadServiceBindings(paths.configDir, service),
  });
  ipcOpts.investigationLive = createLiveInvestigator({ db, makeExecutor: incidentExecutor });
  // IC5b (approve-from-push): the push carries its record's top proposal, read through the owner listing only.
  oncallPush.bindTopProposal((recordId) => remediation.topProposal(recordId));
  ipcOpts.incidentRpcCtx = {
    db,
    engine: incidentEngine,
    // A malformed block THROWS (not an empty map): the cascade then reads as unavailable.
    dependsOn: () => loadDependsOnMap(paths.configDir),
    // IC9a: `incident.investigate` reads a service's declared `sentry_projects`; a malformed block reads as unreadable.
    serviceConfigs: () => loadNimbusServiceConfigsFromConfigDir(paths.configDir),
    remediation,
    runbooks,
    // `incident.debt` (IC7b): the same git-aware roots the ownership pass binds (`[[filesystem.roots]]` plus
    // the CLI-registered ones), re-read per call; git runs only from `debt/`.
    debt: {
      roots: () =>
        gitAwareRootPaths(
          loadNimbusFilesystemRootsFromConfigDir(paths.configDir),
          loadRegisteredRoots(paths.configDir),
        ).map((path) => ({ path, gitAware: true })),
    },
  };

  return {
    bindIncidentExecutor: (make: MakeExecutor): void => {
      incidentExecutorFactory = make;
    },
  };
}
