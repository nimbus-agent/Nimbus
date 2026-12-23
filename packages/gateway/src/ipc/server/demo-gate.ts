import { RpcMethodError } from "./rpc-error.ts";

/**
 * The only `connector.*` methods a demo-rooted gateway serves (invariant I41 clause 6). An
 * ALLOW-list: a connector method added later is refused in the demo until someone decides
 * otherwise, instead of silently becoming a way to put real data into a root labelled
 * "not your data".
 */
export const DEMO_CONNECTOR_READS: ReadonlySet<string> = new Set([
  "connector.listStatus",
  "connector.status",
  "connector.healthHistory",
]);

/** Writes outside `connector.*` that would bring real credentials or real data into the demo root. */
const DEMO_REFUSED_METHODS: ReadonlySet<string> = new Set([
  "vault.set",
  "vault.delete",
  "data.import",
  "extension.install",
  "extension.approveRun",
  "extension.revokeRun",
  "extension.credentialSet",
  "extension.eval",
  // A demo gateway never prepares a connector migration (its boot evaluation is skipped, I41), so
  // these could only act on rows a real install wrote; `retry` would also fetch the official
  // registry into the demo root. `migration.list` stays a read.
  "migration.accept",
  "migration.decline",
  "migration.retry",
  // Installing a pack writes the owner's config layer; the demo root is read-only synthetic data.
  "pack.install",
  "pack.remove",
  // A demo gateway fetches no trust feed (I41); `trust.status` stays a read.
  "trust.refresh",
  // Signed workflow import/export (I59): a demo root has an ephemeral key and synthetic data.
  "workflow.import",
  "workflow.export",
  // A targeted fetch makes a credentialed outbound call and writes a real item into the index;
  // `items.resolve` stays a read of the synthetic index.
  "items.fetch",
  // A security triage changes a real finding in a real scanner (Phase 12 slice 5); the executor is never bound here either.
  "security.triage",
  // The same for a real account or incident.
  "security.respond",
  // A budget or an anomaly answer lands in a real vendor account.
  "cost.ownerWrite",
  // It writes a branch, a commit and a pull request to a real repository; the executors are never bound here.
  "access.draft",
  // A decoy is written into a real folder; the demo root holds nothing worth watching for.
  "honeytoken.plant",
  // `nimbus panic` rotates keys and empties stores; a demo root has nothing to close (`panic.plan` stays a read).
  "panic.run",
  // `nimbus team revoke-peer` revokes grants and removes a pairing; its peer-side twin of panic.run.
  "team.revokePeer",
]);

/** The refusal for `method` on a demo-rooted gateway, or `undefined` when it may proceed. */
export function demoRefusal(method: string): RpcMethodError | undefined {
  const refused =
    method.startsWith("registry.") ||
    // IaC drift D2 (I41): a drift check runs Terraform with real cloud credentials; never in the demo root.
    method.startsWith("iac.") ||
    (method.startsWith("connector.") && !DEMO_CONNECTOR_READS.has(method)) ||
    DEMO_REFUSED_METHODS.has(method);
  if (!refused) return undefined;
  return new RpcMethodError(
    -32000,
    `ERR_DEMO_FORBIDDEN: ${method} is not available in the demo root, which holds only the synthetic "Acme" org. Run it without --demo to use your real install.`,
    { kind: "demo_forbidden", method },
  );
}
