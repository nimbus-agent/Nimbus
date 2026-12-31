/** What a record keeps of a deployment and of what stands behind it. */

import type { LinkedChange, LinkedCiRun } from "../../agents/_lib/deployment-links.ts";
import type { OncallDeployment } from "../../agents/_lib/oncall-types.ts";
import type { CandidateDeployment, CiView, PrView } from "../incident-record-types.ts";
import { oneLine } from "./caps.ts";

export const MINUTE_MS = 60_000;

export function deploymentViewOf(d: OncallDeployment, openedAtMs: number): CandidateDeployment {
  return {
    id: d.id,
    title: oneLine(d.title),
    url: d.url,
    provider: d.provider,
    environment: d.environment,
    sha: d.sha,
    ref: d.ref,
    startedAtMs: d.startedAtMs,
    finishedAtMs: d.finishedAtMs,
    conclusion: d.conclusion,
    minutesBeforeOpen: Math.floor((openedAtMs - d.startedAtMs) / MINUTE_MS),
  };
}

export function prViewOf(found: LinkedChange | null): PrView | null {
  if (found === null) return null;
  return { ...found.change, title: oneLine(found.change.title), rule: found.rule };
}

export function ciViewOf(found: LinkedCiRun | null): CiView | null {
  if (found === null) return null;
  return { ...found.ciRun, title: oneLine(found.ciRun.title), rule: found.rule };
}
