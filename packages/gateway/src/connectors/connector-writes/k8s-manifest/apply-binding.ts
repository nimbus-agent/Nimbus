// The hashes and names that bind an apply to the plan the owner was shown.

import { createHash } from "node:crypto";
import { codeUnitCompare } from "../../../util/code-unit-compare.ts";
import { isPlainObject, ownValue } from "../../../util/json-object.ts";
import { isDnsLabel } from "../k8s-limits.ts";
import { isPlainContext } from "./input-shape.ts";
import { K8S_KINDS, type K8sObject, parseK8sManifest } from "./manifest-parse.ts";

const PLAN_HASH_DOMAIN = "nimbus-k8s-manifest-v2";
const DIFF_HASH_DOMAIN = "nimbus-k8s-diff-v1";

/**
 * The plan hash (v2): sha256 of the domain, the context, the namespace and the exact manifest text,
 * newline-separated, as UTF-8. The connector computes the same value; the gateway never takes the
 * connector's (the differential test pins the domain string against the installed handlers).
 */
export function k8sPlanHash(context: string, namespace: string, manifest: string): string {
  return createHash("sha256")
    .update([PLAN_HASH_DOMAIN, context, namespace, manifest].join("\n"), "utf8")
    .digest("hex");
}

/** The diff hash: sha256 of the domain, a newline and the diff text, as UTF-8. */
export function k8sDiffHash(diff: string): string {
  return createHash("sha256").update(`${DIFF_HASH_DOMAIN}\n${diff}`, "utf8").digest("hex");
}

/** The sorted `<resource prefix>/<name>` lines `kubectl -o name` must report for these objects. */
export function expectedObjectNames(objects: readonly K8sObject[]): string[] {
  return objects
    .map((o) => `${K8S_KINDS[o.kind]?.prefix ?? o.kind}/${o.name}`)
    .sort(codeUnitCompare);
}

/** The first characters of the plan hash the confirm text of a several-object apply carries. */
const CONFIRM_HASH_CHARS = 12;

/**
 * The target the owner types for an apply, derived from the gateway's own parse of the input (never
 * from a field the caller sent): one object `<context>/<namespace> <Kind>/<name>`; several
 * `<context>/<namespace> <N> objects <first 12 hex of the plan hash>`. The hash prefix makes two
 * different object sets of the same size in one namespace type differently. `undefined` when the
 * input is not a valid apply. For one object the text proves WHICH object, not what changes: the
 * manifest and the diff are on screen above it.
 */
export function k8sConfirmTarget(input: unknown): string | undefined {
  if (!isPlainObject(input)) return undefined;
  const context = ownValue(input, "context");
  const namespace = ownValue(input, "namespace");
  const manifest = ownValue(input, "manifest");
  if (!isPlainContext(context) || !isDnsLabel(namespace) || typeof manifest !== "string") {
    return undefined;
  }
  const parsed = parseK8sManifest(manifest, namespace);
  if (!parsed.ok) return undefined;
  const where = `${context}/${namespace}`;
  const [only] = parsed.objects;
  if (parsed.objects.length === 1 && only !== undefined) {
    return `${where} ${only.kind}/${only.name}`;
  }
  const hash = k8sPlanHash(context, namespace, manifest).slice(0, CONFIRM_HASH_CHARS);
  return `${where} ${String(parsed.objects.length)} objects ${hash}`;
}
