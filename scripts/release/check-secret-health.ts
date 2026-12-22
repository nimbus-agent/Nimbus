import {
  certChecks,
  inventoryRows,
  patChecks,
  workflowRows,
} from "./check-secret-health/inputs.ts";
import { runSecretHealth } from "./check-secret-health/run.ts";
import { createGitHubApi } from "./gh-api.ts";

export {
  type CertDecoder,
  type CertStatus,
  evaluateCertExpiry,
  safeParseDate,
} from "./check-secret-health/cert-expiry.ts";
export {
  classifyAppMint,
  classifyPatProbe,
  describePatOutcome,
  type PatStatus,
  type PatStrategy,
} from "./check-secret-health/pat-probe.ts";
export {
  classifyProvenanceOutcome,
  composeProvenanceDetail,
  type ProvenanceStatus,
} from "./check-secret-health/provenance-status.ts";
export {
  ALL_HEALTH_STATUSES,
  annotationsFor,
  BROKEN_HEADING,
  HEALTH_STATUS_CATALOGUE_COMPLETE,
  HEALTHY_HEADING,
  type HealthRow,
  type HealthStatus,
  SCHEDULED_HEADING,
  type Severity,
  severityOf,
  summarize,
} from "./check-secret-health/report.ts";
export { runSecretHealth } from "./check-secret-health/run.ts";

if (import.meta.main) {
  const repo = process.env["GITHUB_REPOSITORY"];
  const token = process.env["GITHUB_TOKEN"];
  if (!repo || !token) {
    console.error("check-secret-health: GITHUB_REPOSITORY + GITHUB_TOKEN required");
    process.exit(2);
  }
  const rawThreshold = Number(process.env["THRESHOLD_DAYS"] ?? "21");
  const thresholdDays = Number.isFinite(rawThreshold) && rawThreshold >= 0 ? rawThreshold : 21;
  // Listing the secrets takes a while; `now` below is read after it.
  const inventory = await inventoryRows(process.env["AUDITOR_TOKEN"] ?? "");
  const { hardFailure } = await runSecretHealth({
    api: createGitHubApi({ token, repo }),
    now: new Date(),
    thresholdDays,
    pats: patChecks(process.env),
    certs: certChecks(process.env),
    extraRows: [...workflowRows(process.env), ...inventory],
  });
  // process.exit() after awaited I/O can truncate buffered stdout before it
  // flushes — a recurring defect class in this project (it previously caused
  // exit 127 on SUCCESS in a sibling task) — and the `console.log(s.table)`
  // inside runSecretHealth just above is exactly that exposure, made larger by
  // this branch's extra provenance/absence rows. process.exitCode lets the
  // event loop drain naturally instead.
  process.exitCode = hardFailure ? 1 : 0;
}
