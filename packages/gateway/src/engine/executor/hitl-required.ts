/** Which action types need a person's approval (I2), and which of them only the local owner may give (I20). */

import { isStandingRuleActionType } from "./action-types.ts";

const HITL_REQUIRED_BACKING = new Set<string>([
  "file.delete",
  "file.move",
  "file.rename",
  "file.create",
  "email.send",
  "email.draft.send",
  "email.draft.create",
  "calendar.event.create",
  "calendar.event.delete",
  "photo.delete",
  "onedrive.delete",
  "onedrive.move",
  "slack.message.post",
  "teams.message.post",
  "teams.message.postChat",
  "linear.issue.create",
  "linear.issue.update",
  "linear.comment.create",
  "jira.issue.create",
  "jira.issue.update",
  "jira.comment.add",
  "monday.item.create",
  "monday.item.update",
  "monday.comment.add",
  "monday.item.status",
  "monday.item.assign",
  "azure_devops.ticket.create",
  "azure_devops.ticket.comment",
  "azure_devops.ticket.update",
  "azure_devops.ticket.state",
  "azure_devops.ticket.assign",
  "notion.page.create",
  "notion.page.update",
  "notion.block.append",
  "notion.comment.create",
  "notion.knowledge.write",
  "obsidian.note.append",
  "confluence.page.create",
  "confluence.page.update",
  "confluence.comment.add",
  "confluence.knowledge.write",
  "repo.pr.merge",
  "repo.pr.close",
  "repo.branch.delete",
  "repo.tag.create",
  "repo.commit.push",
  // Per-connector git-host types (`repo.*` stays: dropping it ungates its emitters); the prefix is `serviceOf()`'s I29 destination and I20 scope.
  "github.pr.merge",
  "github.pr.close",
  "github.issue.create",
  "github.branch.delete",
  "github.tag.create",
  // @nimbus-dev/connectors 0.4.0 — the Wave-2 writes it added (Phase 9.7 B-X).
  "github.issue.comment.create",
  "github.issue.labels.add",
  "github.issue.assignees.add",
  "github.issue.state.set",
  "gitlab.issue.create",
  "gitlab.issue.note.create",
  "gitlab.mr.note.create",
  "gitlab.issue.labels.add",
  "gitlab.issue.assignees.add",
  "gitlab.issue.state.set",
  "jira.issue.transition",
  // @nimbus-dev/connectors 0.19.0 — the issue edits and removes, the PR review, Jira assign, Linear labels.
  "github.issue.labels.remove",
  "github.issue.assignees.remove",
  "github.issue.update",
  "github.pr.review.create",
  "gitlab.issue.labels.remove",
  "gitlab.issue.assignees.remove",
  "gitlab.issue.update",
  "jira.issue.assign",
  "linear.issue.labels.add",
  "linear.issue.labels.remove",
  "outlook.draft.create",
  "discord.message.post",
  "confluence.page.append",
  // Wave-3 writes from connectors 0.6.0 (9.7 C1), 0.22.0, 0.25.0, 0.28.0, 0.29.0 and 0.30.0: hand-written (I2), never derived from the rows.
  "github.branch.create",
  "github.pr.create",
  "github.pr.update",
  "gitlab.branch.create",
  "gitlab.mr.create",
  "gitlab.mr.update",
  "launchdarkly.flag.toggle",
  "launchdarkly.flag.rollout.set",
  "flagsmith.feature.state.set",
  "unleash.feature.toggle",
  "split.flag.kill",
  "split.flag.restore",
  "semgrep.finding.triage",
  "sonarqube.issue.transition",
  "sonarqube.hotspot.change_status",
  "gitguardian.incident.set_status",
  "firehydrant.incident.resolve",
  "firehydrant.incident.close",
  "okta.user.suspend",
  "okta.user.unsuspend",
  "jira.ops.alert.acknowledge",
  "jira.ops.alert.close",
  "aws.cost.allocation_tag.update",
  "azure.advisor.recommendation.dismiss",
  "azure.advisor.recommendation.postpone",
  "azure.advisor.recommendation.reactivate",
  "gcp.recommendation.mark_claimed",
  "gcp.recommendation.mark_succeeded",
  "gcp.recommendation.mark_failed",
  "gcp.recommendation.mark_dismissed",
  "cloudzero.insight.update",
  "cloudzero.recommendation.update",
  "cloudhealth.anomaly.update",
  "flexera.recommendation.update",
  // Wave 7 — files + cloud.
  "google_drive.file.create",
  "google_drive.file.move",
  "google_drive.file.rename",
  "google_drive.file.trash",
  "onedrive.item.delete",
  "onedrive.item.move",
  // Wave 6 — mail + calendar, per connector: the ledger records "gmail" or "outlook", never "email".
  "gmail.draft.create",
  "gmail.draft.send",
  "gmail.message.send",
  "gmail.thread.archive",
  "outlook.mail.send",
  "outlook.calendar.create",
  "outlook.calendar.delete",
  "fastmail.mail.send",
  "imap.mail.send",
  "protonmail.mail.send",
  "apple.mail.send",
  "apple.mail.draft.create",
  "apple.calendar.event.create",
  "apple.calendar.event.delete",
  "google_calendar.event.create",
  "google_calendar.event.update",
  "google_calendar.event.delete",
  // Wave 4 — comms.
  "slack.chat.post",
  "teams.chat.post",
  // Wave 3 — repos + CI (and the Wave 2 Bitbucket comment, @nimbus-dev/connectors PR 106).
  "bitbucket.pr.merge",
  "bitbucket.pr.comment.create",
  "gitlab.mr.merge",
  // Wave 4 — multi-file commits (classified, never offered; D1c adds their bound preview).
  "github.file.commit",
  "gitlab.commit.create",
  "pipeline.trigger",
  "pipeline.cancel",
  "pipeline.rerun",
  "jenkins.build.trigger",
  "jenkins.build.abort",
  "github_actions.run.trigger",
  "github_actions.run.cancel",
  "circleci.pipeline.trigger",
  "circleci.job.cancel",
  "gitlab.pipeline.retry",
  "gitlab.pipeline.cancel",
  // Wave 4 — deploy triggers and mobile release (D3b).
  "vercel.deployment.redeploy",
  "vercel.deployment.promote",
  "netlify.build.trigger",
  "bitrise.build.trigger",
  "codemagic.build.trigger",
  "testflight.build.distribute",
  "firebase.release.distribute",
  "aws.ecs.service.update",
  "aws.lambda.invoke",
  "aws.ec2.instance.stop",
  "aws.ec2.instance.start",
  "aws.budget.create",
  "aws.budget.update",
  "aws.budget.delete",
  "aws.cost.anomaly_monitor.create",
  "aws.cost.anomaly_monitor.update",
  "aws.cost.anomaly_monitor.delete",
  "aws.cost.anomaly_subscription.create",
  "aws.cost.anomaly_subscription.update",
  "aws.cost.anomaly_subscription.delete",
  "azure.app_service.restart",
  "azure.aks.node_pool.scale",
  "azure.budget.create",
  "azure.budget.update",
  "azure.budget.delete",
  "gcp.cloud_run.deploy",
  "gcp.gke.workload.restart",
  "gcp.budget.create",
  "gcp.budget.update",
  "gcp.budget.delete",
  "vantage.budget.create",
  "vantage.budget.update",
  "vantage.budget.delete",
  "kubecost.budget.create",
  "kubecost.budget.update",
  "kubecost.budget.delete",
  "cloudzero.budget.create",
  "cloudzero.budget.update",
  "cloudzero.budget.delete",
  "datadog.budget.create",
  "datadog.budget.update",
  "datadog.budget.delete",
  "cloudhealth.budget.create",
  "cloudhealth.budget.update",
  "cloudhealth.budget.delete",
  "flexera.budget.create",
  "flexera.budget.update",
  "flexera.budget.delete",
  "iac.terraform.apply",
  "iac.terraform.destroy",
  "iac.terraform.apply_refresh_only",
  "iac.cloudformation.deploy",
  "iac.pulumi.up",
  "iac.cloudformation.changeset.discard",
  "iac.terraform.init",
  "kubernetes.rollout.restart",
  "kubernetes.pod.delete",
  "kubernetes.deployment.scale",
  "kubernetes.manifest.apply",
  "pagerduty.incident.acknowledge",
  "pagerduty.incident.resolve",
  "pagerduty.incident.escalate",
  "deployment.apply",
  "deployment.rollback",
  "infra.apply",
  "infra.destroy",
  "k8s.apply",
  "k8s.delete",
  "k8s.rollout.restart",
  "cloud.resource.scale",
  "cloud.resource.stop",
  "alert.acknowledge",
  "alert.silence",
  "incident.escalate",
  "incident.resolve",
  "data.delete",
  // A backup import replaces stored credentials and may bring another index. Gate site: ipc/data-rpc.ts. Never delegable (I20).
  "data.import",
  "connector.remove",
  // Local-auth reuse (gh, aws, kubectl): a secret the owner never typed (NN 2), one type for every source (I3). Gate site: connectors/local-auth/adopt-local-auth.ts.
  "connector.adoptLocalAuth",
  "extension.autoUpdate",
  "extension.downgrade",
  "extension.install",
  // Extension runtime § 4.4: consent to RUN unattended, apart from install. Gate site: extensions/approve-run.ts.
  "extension.run",
  // connector-unbundling spec § 7.2: the ONE owner decision that moves a bundled connector to its signed extension (install, run and credential
  // grants together). Gate site: extensions/migration/migration-engine.ts (`migrationConsentViaGate`). Never delegable (I20).
  "extension.migrate",
  // `nimbus eval --extension` (offline, no credentials). Gate site: extensions/installed-eval.ts, via dispatchers.ts's gate-only executor. Never delegable.
  "extension.eval",
  // Adding a registry pins a trust root. Gate site: ipc/registry-rpc.ts, via dispatchers.ts's gate-only executor. Never delegable (see tryDelegatedApproval).
  "registry.add",
  // Role-pack install writes the owner's config layer. Gate site: packs/pack-install.ts, via the same gate-only executor. Never delegable (see tryDelegatedApproval).
  "pack.install",
  // Phase 9.7 S4 connector write opt-in. Gate site: the `connector.writes.enable` IPC handler (I20).
  "connector.writes.enable",
  // Phase 10 SA3 (I55): creating or resuming a standing rule. Gate site: ipc/standing-rpc.ts, no delegation (I20), refused unless the owner's own prompt answered (`answerSource`).
  "standing.rule.create",
  "standing.rule.resume",
  // Signed workflow import (I59). Gate site: ipc/workflow-import-rpc.ts via owner-only-approval.ts (I20).
  "workflow.import",
  // Model access to a saved generated tool (I60), approved by a person over the verbatim input. Gate site: toolgen/toolgen-model-door.ts via `engine/owner-only-approval.ts` (I20).
  "tool.model.invoke",
  "connector.addMcp",
  "data.export",
  "connector.reindex",
  "vault.set",
  "vault.delete",
  "teamvault.put",
  "teamvault.delete",
  // Phase 6 Slice 7 Wave 7c — warehouse/BI writes, kept in sync with warehouse-bi.ts by rows.test.ts.
  "snowflake.tag.set",
  "snowflake.comment.set",
  "tableau.datasource.refresh",
  "tableau.workbook.refresh",
  "looker.datagroup.trigger",
  "looker.schedule.run_once",
  "powerbi.dataset.refresh",
  "powerbi.dataflow.refresh",
  "montecarlo.incident.acknowledge",
  "montecarlo.incident.resolve",
  "bigeye.issue.acknowledge",
  "bigeye.issue.resolve",
  // Phase 6 Slice 9 W1 — GitOps + ML writes, kept in sync with gitops-ml.ts by rows.test.ts.
  "argocd.app.sync",
  "argocd.app.rollback",
  "flux.kustomization.reconcile",
  "flux.helmrelease.reconcile",
  "mlflow.model.promote",
  "mlflow.model.transition_stage",
  // Phase 6 Slice 8 — outbound share publish (I27): share/share-gate.ts redacts → owner HITL → signs → persists → audits.
  "share.publish",
  // Phase 8 egress-ledger — the sole retention-edit mutation (I29): the egress.prune RPC asks the owner before pruning the ledger.
  "egress.prune",
  // Customer-data guard (I67): a reveal to agents, or one commit allowed past the hook; typed confirm and
  // a person's answer only. Gate site: guard/guard-actions.ts, via ipc/server/dispatchers/guard-rpcs.ts.
  "guard.reveal",
  "guard.allow",
  "honeytoken.acknowledge", // I69: ends an alert; the same gate site and the same answers
  // I40: a RESERVED name, and inert. Nothing constructs an action of type `tool.save`: saving a generated
  // tool asks through `toolgen-save-gate.ts`'s own broker, as `code.execute` (I33), `computer.action` (I35)
  // and `tool.generate` (I39) do through theirs, which are deliberately ABSENT here. So this entry does not
  // mean that the save gate consults HITL_REQUIRED.
  "tool.save",
]);

export const HITL_REQUIRED = Object.freeze({
  has(x: string): boolean {
    return HITL_REQUIRED_BACKING.has(x);
  },
  get size(): number {
    return HITL_REQUIRED_BACKING.size;
  },
  *[Symbol.iterator](): IterableIterator<string> {
    yield* HITL_REQUIRED_BACKING;
  },
  entries(): IterableIterator<[string, string]> {
    return HITL_REQUIRED_BACKING.entries();
  },
  keys(): IterableIterator<string> {
    return HITL_REQUIRED_BACKING.keys();
  },
  values(): IterableIterator<string> {
    return HITL_REQUIRED_BACKING.values();
  },
  forEach(
    callbackfn: (value: string, value2: string, set: ReadonlySet<string>) => void,
    thisArg?: unknown,
  ): void {
    for (const v of HITL_REQUIRED_BACKING) {
      callbackfn.call(thisArg, v, v, HITL_REQUIRED);
    }
  },
  add(_value: string): never {
    throw new TypeError(
      "HITL_REQUIRED is immutable; edit HITL_REQUIRED_BACKING in executor/hitl-required.ts instead",
    );
  },
}) as unknown as ReadonlySet<string>;

/**
 * The types only the LOCAL owner may approve, whatever delegate is active (I20): a trust root, local
 * code, a pack install, a connector write opt-in, a standing rule, a workflow import, a model call of
 * a saved generated tool, a customer-data guard action, a backup import (it replaces stored credentials).
 */
export function isOwnerOnlyActionType(type: string): boolean {
  return (
    type === "registry.add" ||
    type === "pack.install" ||
    type === "connector.writes.enable" ||
    type === "workflow.import" ||
    type === "tool.model.invoke" ||
    type === "data.import" ||
    isStandingRuleActionType(type) ||
    type.startsWith("extension.") ||
    type.startsWith("guard.") ||
    type.startsWith("honeytoken.")
  );
}
