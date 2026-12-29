// What the model may never apply: a manifest that reaches the node or binds cluster rights.

import { isRecord, ownValue } from "../../../util/json-object.ts";
import { isDnsLabel, K8S_LIMITS, K8S_MODEL_REFUSALS } from "../k8s-limits.ts";
import { loadDocuments, parseK8sManifest } from "./manifest-parse.ts";
import { manifestTextRefusal } from "./text-prescan.ts";

// ---------------------------------------------------------------------------------------------
// The model-door scan

const RBAC_KINDS: ReadonlySet<string> = new Set([
  "Role",
  "RoleBinding",
  "ClusterRole",
  "ClusterRoleBinding",
]);
const APPARMOR_ANNOTATION = "container.apparmor.security.beta.kubernetes.io/";

function isUnconfined(v: unknown): boolean {
  return typeof v === "string" && v.toLowerCase() === "unconfined";
}

/** Whether one mapping key/value is a privileged or host-access setting (R2-7, R3-5). */
function entryHoldsHostAccess(key: string, value: unknown): boolean {
  switch (key) {
    case "hostPath":
    case "hostPort":
    case "sysctls":
      return true;
    case "privileged":
    case "hostNetwork":
    case "hostPID":
    case "hostIPC":
    case "allowPrivilegeEscalation":
    case "hostProcess":
      return value !== false;
    case "procMount":
      return value !== "Default";
    case "capabilities":
      return isRecord(value) && Object.hasOwn(value, "add") && !isEmptyList(value["add"]);
    case "seccompProfile":
    case "appArmorProfile":
      return isRecord(value) && Object.hasOwn(value, "type") && !isConfined(value["type"]);
    case "seLinuxOptions":
      return !isBaselineSeLinux(value);
    default:
      return key.startsWith(APPARMOR_ANNOTATION) && isUnconfined(value);
  }
}

/** The SELinux `type` values the Pod Security baseline profile allows (an empty one included). */
const BASELINE_SELINUX_TYPES: ReadonlySet<string> = new Set([
  "",
  "container_t",
  "container_init_t",
  "container_kvm_t",
  "container_engine_t",
]);

/**
 * Whether `seLinuxOptions` stays inside the Pod Security baseline: a mapping whose `type` is absent
 * or one of {@link BASELINE_SELINUX_TYPES}, whose `user` and `role` are absent or empty, and with no
 * other key than `level`. Anything else (another type, a user or role, a non-mapping) is refused.
 */
function isBaselineSeLinux(v: unknown): boolean {
  if (!isRecord(v)) return false;
  for (const key of Object.keys(v)) {
    const value = v[key];
    if (key === "level") continue;
    if (key === "type") {
      if (typeof value !== "string" || !BASELINE_SELINUX_TYPES.has(value)) return false;
    } else if (key === "user" || key === "role") {
      if (value !== "") return false;
    } else {
      return false;
    }
  }
  return true;
}

function isEmptyList(v: unknown): boolean {
  return Array.isArray(v) && v.length === 0;
}

/** A profile `type` that is a string other than `Unconfined`, compared without regard to case. */
function isConfined(type: unknown): boolean {
  return typeof type === "string" && !isUnconfined(type);
}

/** Recursively: does any mapping, at any depth, hold a privileged or host-access setting? */
function holdsHostAccess(node: unknown, depth: number): boolean {
  if (depth > K8S_LIMITS.maxYamlDepth + 2) return true; // deeper than the parser allows: refuse
  if (Array.isArray(node)) return node.some((el) => holdsHostAccess(el, depth + 1));
  if (!isRecord(node)) return false;
  for (const key of Object.keys(node)) {
    const value = node[key];
    if (entryHoldsHostAccess(key, value) || holdsHostAccess(value, depth + 1)) return true;
  }
  return false;
}

/**
 * The model-door refusal of a Kubernetes apply, pure and input-only (the owner's doors are not
 * restricted, OR-D3-6): an RBAC kind, or, in any document at any depth, a privileged or
 * host-access setting. An input that does not parse is refused too (the scan could not run).
 */
export function k8sModelRefusal(input: Readonly<Record<string, unknown>>): string | undefined {
  const manifest = ownValue(input, "manifest");
  const namespace = ownValue(input, "namespace");
  if (manifestTextRefusal(manifest) !== undefined) return K8S_MODEL_REFUSALS.unreadable;
  // The raw documents first: ClusterRole and ClusterRoleBinding are off the kind allowlist, so the
  // full parse below would refuse them without naming the RBAC ruling.
  const docs = loadDocuments(manifest as string);
  if (docs === undefined) return K8S_MODEL_REFUSALS.unreadable;
  const rbac = docs.some((d) => isRecord(d) && RBAC_KINDS.has(String(ownValue(d, "kind"))));
  if (rbac) return K8S_MODEL_REFUSALS.rbacKind;
  if (!isDnsLabel(namespace)) return K8S_MODEL_REFUSALS.unreadable;
  const parsed = parseK8sManifest(manifest, namespace);
  if (!parsed.ok) return K8S_MODEL_REFUSALS.unreadable;
  return parsed.documents.some((d) => holdsHostAccess(d, 0))
    ? K8S_MODEL_REFUSALS.hostAccess
    : undefined;
}
