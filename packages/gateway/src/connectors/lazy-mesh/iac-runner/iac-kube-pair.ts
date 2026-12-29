// packages/gateway/src/connectors/lazy-mesh/iac-runner/iac-kube-pair.ts
// Which approved (context, namespace) pair a Kubernetes call runs for (invariant I15; static D43(d)).
// Split out of `iac-runner.ts` with no behaviour change.
import { type K8sGrant, k8sGrantFor } from "../../connector-writes/k8s-grants.ts";
import { IAC_RUNNER_REFUSALS } from "./iac-refusals.ts";

/** The reads: `namespace` may be absent (the connector defaults it to `default`), `context` too. */
const KUBE_READ_TOOLS: ReadonlySet<string> = new Set([
  "k8s_pod_list",
  "k8s_deployment_get",
  "k8s_deployment_list",
  "k8s_event_list",
]);

/** The lock key of a pair. NUL cannot occur in either name, so two pairs never share a key. */
export function kubeRunKey(context: string, namespace: string): string {
  return `${context}\0${namespace}`;
}

/**
 * The approved pair a kube call runs for, out of `grants`, a FRESH copy of the owner's V86 approvals: a
 * read that names no context takes the only approved one (refused when there are several) and no
 * namespace means `default`; a write names both. Anything not approved is refused.
 */
export function approvedKubePair(
  grants: readonly K8sGrant[],
  toolId: string,
  args: Readonly<Record<string, unknown>>,
): { context: string; grant: K8sGrant; key: string } {
  const isRead = KUBE_READ_TOOLS.has(toolId);
  const contexts = [...new Set(grants.map((g) => g.context))];
  let context: unknown = args["context"];
  if (context === undefined && isRead) {
    if (contexts.length > 1) throw new Error(IAC_RUNNER_REFUSALS.kubeNoContext);
    context = contexts[0];
  }
  const given = args["namespace"];
  const namespace: unknown = given === undefined && isRead ? "default" : given;
  if (typeof context !== "string" || typeof namespace !== "string") {
    throw new TypeError(IAC_RUNNER_REFUSALS.kubeNotApproved);
  }
  const grant = k8sGrantFor(grants, context, namespace);
  if (grant === undefined) throw new Error(IAC_RUNNER_REFUSALS.kubeNotApproved);
  return { context, grant, key: kubeRunKey(context, namespace) };
}
