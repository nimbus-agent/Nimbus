// packages/gateway/src/connectors/lazy-mesh/iac-runner/iac-changes.ts
// The approved infrastructure changes the runner is carrying out. A plain `nimbus stop` is refused while
// one runs (`gateway-main/gateway-shutdown.ts`): ended half way, it can leave the infrastructure partly changed.

/**
 * The runner's tools that change infrastructure, as a person reads them. Two writes are missing on
 * purpose: `iac_terraform_init` writes local files and can be run again, and
 * `iac_cloudformation_changeset_discard` is the gateway's own clean-up.
 */
export const IAC_CHANGE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  iac_terraform_apply: "Terraform apply",
  iac_terraform_destroy: "Terraform destroy",
  iac_terraform_apply_refresh_only: "Terraform refresh-only apply",
  iac_cloudformation_deploy: "CloudFormation deploy",
  k8s_manifest_apply: "Kubernetes manifest apply",
  k8s_rollout_restart: "Kubernetes rollout restart",
  k8s_deployment_scale: "Kubernetes deployment scale",
  k8s_pod_delete: "Kubernetes pod delete",
});

export interface RunningChange {
  readonly what: string;
  /** When the runner was called, in milliseconds since 1970. */
  readonly startedAt: number;
}

/** What a stop needs of the runner. */
export interface IacChangeControl {
  /** From the call until it has its answer AND its process is gone. */
  runningChanges(): readonly RunningChange[];
  /** From here a new change is refused; reads and plans go on until `stop`. */
  refuseNewChanges(): void;
  stop(): Promise<void>;
}

export class IacRunningChanges {
  /** How many things still hold a change: its call, and its process. */
  private readonly holds = new Map<RunningChange, number>();

  /** The change `toolId` is, held once for its call; undefined for a tool that changes nothing. */
  begin(toolId: string): RunningChange | undefined {
    if (!Object.hasOwn(IAC_CHANGE_NAMES, toolId)) return undefined;
    const change = { what: IAC_CHANGE_NAMES[toolId] ?? toolId, startedAt: Date.now() };
    this.hold(change);
    return change;
  }

  hold(change: RunningChange | undefined): void {
    if (change !== undefined) this.holds.set(change, (this.holds.get(change) ?? 0) + 1);
  }

  /** The change is over once nothing holds it. */
  release(change: RunningChange | undefined): void {
    if (change === undefined) return;
    const left = (this.holds.get(change) ?? 0) - 1;
    if (left > 0) this.holds.set(change, left);
    else this.holds.delete(change);
  }

  list(): readonly RunningChange[] {
    return [...this.holds.keys()];
  }
}
