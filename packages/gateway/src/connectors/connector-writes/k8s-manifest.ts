// packages/gateway/src/connectors/connector-writes/k8s-manifest.ts
// The gateway's own reading of a Kubernetes manifest, for the plan-bound apply (Phase 9.7 D3a,
// invariant I54, spec § 15.5). PURE: no process, no file, no network.
//
// Why a second reader exists: the connector's scanner (`connectors/kubernetes/src/manifest-scan.ts`)
// is the first, and nothing it says about its own scan is an identity. The gateway parses the same
// text with `js-yaml` behind a lexical pre-scan, and the settle step (`engine/k8s-settle.ts`)
// accepts the connector's plan only when the two readers agree on the multiset of
// `(apiVersion, kind, name, namespace?)`. Two independent readers must agree or the write is refused.
//
// What is parsed, and how: the pre-scan mirrors the connector's refusals (tabs, control characters,
// a BOM, Unicode line separators, `&` anchors, `*` aliases, `!` tags, `<<` merge keys, `%`
// directives, `...`, flow collections in a value position); then `loadAll` with the plain
// `CORE_SCHEMA` (NOT `util/user-yaml-schema.ts`, which adds the merge tag), `json: false` so a
// duplicate key THROWS, and `maxAliases: 0`. No refusal text echoes manifest content.
//
// Secrets are refused on every door (OR-D3-5): the preview cannot show a Secret's value without
// printing it, and the audit must not store it.

import { isPlainObject, ownValue } from "../../util/json-object.ts";
import {
  isDnsLabel,
  isProtectedNamespace,
  K8S_INPUT_KEYS,
  K8S_INPUT_REFUSALS,
} from "./k8s-limits.ts";
import { isPlainContext } from "./k8s-manifest/input-shape.ts";
import { parseK8sManifest } from "./k8s-manifest/manifest-parse.ts";

export {
  expectedObjectNames,
  k8sConfirmTarget,
  k8sDiffHash,
  k8sPlanHash,
} from "./k8s-manifest/apply-binding.ts";
export { k8sModelRefusal } from "./k8s-manifest/host-access.ts";
export { isPlainContext } from "./k8s-manifest/input-shape.ts";
export {
  K8S_KINDS,
  type K8sKindRule,
  type K8sManifestParse,
  type K8sObject,
  parseK8sManifest,
} from "./k8s-manifest/manifest-parse.ts";
export { manifestTextRefusal } from "./k8s-manifest/text-prescan.ts";

/**
 * `PrepareRead.inputRefusal` of the Kubernetes apply: exactly `{ context, namespace, manifest }`,
 * a plain context, a namespace that is a DNS label outside the protected three, and a manifest
 * that parses (see {@link parseK8sManifest}). Run before any read or prompt, on every door. PURE
 * and fixed-text.
 */
export function k8sInputRefusal(input: Readonly<Record<string, unknown>>): string | undefined {
  if (!isPlainObject(input)) return K8S_INPUT_REFUSALS.inputInvalid;
  if (!Object.keys(input).every((k) => K8S_INPUT_KEYS.includes(k))) {
    return K8S_INPUT_REFUSALS.fieldNotTaken;
  }
  if (!isPlainContext(ownValue(input, "context"))) return K8S_INPUT_REFUSALS.contextInvalid;
  const namespace = ownValue(input, "namespace");
  if (!isDnsLabel(namespace)) return K8S_INPUT_REFUSALS.namespaceInvalid;
  if (isProtectedNamespace(namespace)) return K8S_INPUT_REFUSALS.namespaceProtected;
  const parsed = parseK8sManifest(ownValue(input, "manifest"), namespace);
  return parsed.ok ? undefined : parsed.reason;
}
