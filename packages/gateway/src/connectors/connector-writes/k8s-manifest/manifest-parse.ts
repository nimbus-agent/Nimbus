// Parsing a manifest into the objects an apply names: the allowed kinds and the shape of each.

import { CORE_SCHEMA, loadAll } from "js-yaml";
import { isDnsSubdomain, K8S_INPUT_REFUSALS, K8S_LIMITS } from "../k8s-limits.ts";
import { hasOnlyPrintable, manifestTextRefusal, prescanRefuses } from "./text-prescan.ts";

/** One kind the apply may carry: the apiVersion(s) that name it and its `kubectl -o name` prefix. */
export interface K8sKindRule {
  readonly versions: readonly string[];
  readonly prefix: string;
}

/**
 * The namespaced kinds an apply may carry (copied from the connector's `manifest-scan.ts` `ALLOWED`
 * and `manifest-diff.ts` `RESOURCE_PREFIX`; the differential test pins both against the installed
 * connector row by row). Every kind is NAMESPACED; pairing the group defeats a cluster-scoped CRD
 * that declares `kind: Service` in some other group. `Secret` is on the connector's list and is
 * refused here by its own rule.
 */
export const K8S_KINDS: Readonly<Record<string, K8sKindRule>> = Object.freeze({
  Deployment: { versions: ["apps/v1"], prefix: "deployment.apps" },
  StatefulSet: { versions: ["apps/v1"], prefix: "statefulset.apps" },
  DaemonSet: { versions: ["apps/v1"], prefix: "daemonset.apps" },
  ReplicaSet: { versions: ["apps/v1"], prefix: "replicaset.apps" },
  Job: { versions: ["batch/v1"], prefix: "job.batch" },
  CronJob: { versions: ["batch/v1"], prefix: "cronjob.batch" },
  Pod: { versions: ["v1"], prefix: "pod" },
  Service: { versions: ["v1"], prefix: "service" },
  ConfigMap: { versions: ["v1"], prefix: "configmap" },
  Secret: { versions: ["v1"], prefix: "secret" },
  PersistentVolumeClaim: { versions: ["v1"], prefix: "persistentvolumeclaim" },
  ServiceAccount: { versions: ["v1"], prefix: "serviceaccount" },
  Ingress: { versions: ["networking.k8s.io/v1"], prefix: "ingress.networking.k8s.io" },
  NetworkPolicy: { versions: ["networking.k8s.io/v1"], prefix: "networkpolicy.networking.k8s.io" },
  Role: { versions: ["rbac.authorization.k8s.io/v1"], prefix: "role.rbac.authorization.k8s.io" },
  RoleBinding: {
    versions: ["rbac.authorization.k8s.io/v1"],
    prefix: "rolebinding.rbac.authorization.k8s.io",
  },
  HorizontalPodAutoscaler: {
    versions: ["autoscaling/v2", "autoscaling/v1"],
    prefix: "horizontalpodautoscaler.autoscaling",
  },
  PodDisruptionBudget: { versions: ["policy/v1"], prefix: "poddisruptionbudget.policy" },
});

/** One object a manifest declares, as the gateway read it. */
export interface K8sObject {
  readonly apiVersion: string;
  readonly kind: string;
  readonly name: string;
  readonly namespace?: string;
}

export type K8sManifestParse =
  | {
      readonly ok: true;
      readonly objects: readonly K8sObject[];
      /** The parsed documents, one per object, in order (read-only; for the model-door scan). */
      readonly documents: readonly Readonly<Record<string, unknown>>[];
    }
  | { readonly ok: false; readonly reason: string };

function fail(reason: string): { readonly ok: false; readonly reason: string } {
  return { ok: false, reason };
}

// ---------------------------------------------------------------------------------------------
// The parse

type Obj = Record<string, unknown>;

export function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function own(o: Obj, key: string): unknown {
  return Object.hasOwn(o, key) ? o[key] : undefined;
}

/** One document's object, or the fixed reason it is refused. */
function readObject(doc: Obj, namespace: string): K8sObject | string {
  const apiVersion = own(doc, "apiVersion");
  const kind = own(doc, "kind");
  const metadata = own(doc, "metadata");
  if (typeof apiVersion !== "string" || typeof kind !== "string" || !isObj(metadata)) {
    return K8S_INPUT_REFUSALS.manifestUnreadable;
  }
  // kubectl flattens any object whose top-level `items` is an array and applies the items.
  if (Object.hasOwn(doc, "items")) return K8S_INPUT_REFUSALS.manifestUnreadable;
  if (Object.hasOwn(metadata, "generateName")) return K8S_INPUT_REFUSALS.nameInvalid;
  const rule = Object.hasOwn(K8S_KINDS, kind) ? K8S_KINDS[kind] : undefined;
  if (rule === undefined) return K8S_INPUT_REFUSALS.kindNotAllowed;
  if (!rule.versions.includes(apiVersion)) return K8S_INPUT_REFUSALS.apiVersionMismatch;
  if (kind === "Secret") return K8S_INPUT_REFUSALS.secretRefused;
  const name = own(metadata, "name");
  if (!isDnsSubdomain(name)) return K8S_INPUT_REFUSALS.nameInvalid;
  const ns = own(metadata, "namespace");
  if (ns !== undefined && ns !== namespace) return K8S_INPUT_REFUSALS.namespaceDiffers;
  return { apiVersion, kind, name, ...(ns === undefined ? {} : { namespace: ns as string }) };
}

/**
 * The documents of `source` (already size-checked), or `undefined` when the text holds a form the
 * pre-scan refuses or `js-yaml` (core schema, duplicate keys throw, no aliases) cannot read.
 */
export function loadDocuments(source: string): unknown[] | undefined {
  if (!hasOnlyPrintable(source) || prescanRefuses(source)) return undefined;
  try {
    return loadAll(source, {
      schema: CORE_SCHEMA,
      json: false,
      maxAliases: 0,
      maxDepth: K8S_LIMITS.maxYamlDepth,
    });
  } catch {
    return undefined;
  }
}

/**
 * Reads `manifest` for an apply into `namespace`: the text rules, the lexical pre-scan, `js-yaml`
 * with the core schema, then per document the kind and apiVersion pairing, a plain name, and the
 * namespace agreement. At most {@link K8S_LIMITS.maxObjects} objects, no Secret, no object twice.
 * Never throws; the reason is a fixed text.
 */
export function parseK8sManifest(manifest: unknown, namespace: string): K8sManifestParse {
  const text = manifestTextRefusal(manifest);
  if (text !== undefined) return fail(text);
  const docs = loadDocuments(manifest as string);
  if (docs === undefined) return fail(K8S_INPUT_REFUSALS.manifestUnreadable);
  const objects: K8sObject[] = [];
  const documents: Obj[] = [];
  const seen = new Set<string>();
  for (const doc of docs) {
    if (doc === null || doc === undefined) continue; // an empty document holds no object
    if (!isObj(doc)) return fail(K8S_INPUT_REFUSALS.manifestUnreadable);
    const object = readObject(doc, namespace);
    if (typeof object === "string") return fail(object);
    const key = `${object.kind}/${object.name}`;
    if (seen.has(key)) return fail(K8S_INPUT_REFUSALS.duplicateObject);
    seen.add(key);
    objects.push(object);
    documents.push(doc);
    if (objects.length > K8S_LIMITS.maxObjects) return fail(K8S_INPUT_REFUSALS.tooManyObjects);
  }
  if (objects.length === 0) return fail(K8S_INPUT_REFUSALS.manifestNoObjects);
  return { ok: true, objects, documents };
}
