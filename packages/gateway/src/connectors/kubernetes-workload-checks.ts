// The security-relevant facts of one Deployment, computed from the spec `kubectl` returned (Phase 12 Wave 2). Only the
// fixed ids below and one service label leave this file: never an env value, an argument, an image or an annotation.
import { compareCodeUnits } from "../security/findings/normalize.ts";
import { asRecord, stringField } from "./unknown-record.ts";

export type WorkloadCheck =
  | "host-network"
  | "host-path-volume"
  | "host-pid"
  | "privileged-container"
  | "runs-as-root"
  | "sys-admin-capability";

const SYS_ADMIN: ReadonlySet<unknown> = new Set(["SYS_ADMIN", "CAP_SYS_ADMIN", "ALL"]);
const LABEL_MAX = 128;

type Obj = Record<string, unknown>;

function records(v: unknown): Obj[] {
  if (!Array.isArray(v)) return [];
  return (v as unknown[]).map(asRecord).filter((r): r is Obj => r !== undefined);
}

function podTemplate(deployment: Obj): Obj | undefined {
  return asRecord(asRecord(deployment["spec"])?.["template"]);
}

/** The failed checks, sorted; `undefined` when there is no pod spec to check (which is not the same as none failed). */
export function workloadChecks(deployment: Obj): WorkloadCheck[] | undefined {
  const pod = asRecord(podTemplate(deployment)?.["spec"]);
  if (pod === undefined) return undefined;
  const found = new Set<WorkloadCheck>();
  if (pod["hostNetwork"] === true) found.add("host-network");
  if (pod["hostPID"] === true) found.add("host-pid");
  if (records(pod["volumes"]).some((v) => asRecord(v["hostPath"]) !== undefined)) {
    found.add("host-path-volume");
  }
  const podUser = asRecord(pod["securityContext"])?.["runAsUser"];
  for (const c of [...records(pod["containers"]), ...records(pod["initContainers"])]) {
    const own = asRecord(c["securityContext"]) ?? {};
    if (own["privileged"] === true) found.add("privileged-container");
    if ((own["runAsUser"] ?? podUser) === 0) found.add("runs-as-root");
    const added = asRecord(own["capabilities"])?.["add"];
    if (Array.isArray(added) && added.some((a: unknown) => SYS_ADMIN.has(a))) {
      found.add("sys-admin-capability");
    }
  }
  return [...found].sort(compareCodeUnits);
}

/** `app.kubernetes.io/name`, else `app`, from the pod template's labels, else the Deployment's own. */
export function workloadServiceLabel(deployment: Obj): string | null {
  for (const holder of [podTemplate(deployment), deployment]) {
    const labels = asRecord(asRecord(holder?.["metadata"])?.["labels"]) ?? {};
    const label = [labels["app.kubernetes.io/name"], labels["app"]].find(
      (l) => typeof l === "string" && l !== "",
    );
    if (typeof label === "string") return label.slice(0, LABEL_MAX);
  }
  return null;
}
