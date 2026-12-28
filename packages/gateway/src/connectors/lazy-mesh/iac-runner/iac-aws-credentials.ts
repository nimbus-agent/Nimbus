// packages/gateway/src/connectors/lazy-mesh/iac-runner/iac-aws-credentials.ts
// The runner's one door to an AWS credential (invariant I68): the stored key, an AWS STS session or a HashiCorp Vault
// credential, by the source the owner set, and never one in place of another.
import type { Database } from "bun:sqlite";
import { join } from "node:path";
import type { IacAwsSource } from "../../../config/iac-aws-source.ts";
import type { spawnCapture } from "../../../platform/spawn-capture.ts";
import type { NimbusVault } from "../../../vault/nimbus-vault.ts";
import type { IacGrants } from "../../connector-writes/iac-grants.ts";
import type { IacBinary } from "./iac-install-reads.ts";
import { awsCredentialFacts, mintAwsSession, storedAwsEnv, stsRefusal } from "./iac-jit-aws.ts";
import { IacLeaseRecord } from "./iac-jit-leases.ts";
import { type IacAwsCall, type IacAwsCredential, nothingToRelease } from "./iac-jit-session.ts";
import { IacVaultJit } from "./iac-jit-vault.ts";
import { IAC_RUNNER_REFUSALS } from "./iac-refusals.ts";

/** What the boot gives the runner: the owner's setting, frozen for the process, and the database of the records. */
export interface IacAwsJit {
  readonly source: IacAwsSource;
  readonly db: Database;
  /** Test seam; production: `spawnCapture`. */
  readonly run?: typeof spawnCapture;
  readonly now?: () => number;
  /** Test seam for the pauses. */
  readonly wait?: (ms: number) => Promise<void>;
}

export interface IacAwsCredentialsDeps {
  readonly vault: NimbusVault;
  readonly platform: NodeJS.Platform;
  /** Absent: no source can be set (a mesh built without the boot's options). */
  readonly jit: IacAwsJit | undefined;
  readonly iacRoot: string;
  readonly grants: () => IacGrants;
  readonly resolve: (name: IacBinary) => string | undefined;
  readonly mayHaveOrphans: () => boolean;
}

const STOP_WAIT_MS = 15_000;

export class IacAwsCredentials {
  private readonly stopping = new AbortController();
  private readonly source: IacAwsSource;
  private readonly hcv: IacVaultJit | undefined;

  constructor(private readonly deps: IacAwsCredentialsDeps) {
    const { jit, vault, platform } = deps;
    this.source = jit?.source ?? { kind: "off" };
    if (jit === undefined || this.source.kind !== "vault") return;
    this.hcv = new IacVaultJit({
      ...jit,
      source: this.source,
      vault,
      platform,
      leases: new IacLeaseRecord(join(deps.iacRoot, "jit-leases.json")),
      resolveCli: () => deps.resolve("vault"),
      mayHaveOrphans: deps.mayHaveOrphans,
      signal: this.stopping.signal,
    });
    // At boot: what a gateway that died left behind should not wait for the next run.
    this.hcv.sweep();
  }

  /** Whether the source has what it needs in the Vault, and the stored region: never the credential itself. */
  async facts(): Promise<{ readonly ok: boolean; readonly region: string }> {
    const stored = await awsCredentialFacts(this.deps.vault);
    return this.hcv === undefined ? stored : { ok: true, region: stored.region };
  }

  /**
   * Why a run that needs an AWS credential cannot get a temporary one, for the preflight (so the owner is never asked to
   * approve a run that must fail); `undefined` when it can, or needs none. Asks nobody outside this machine.
   */
  async refusal(region?: string): Promise<string | undefined> {
    const { source } = this;
    if (source.kind === "off" || !this.deps.grants().clouds.includes("aws")) return undefined;
    if (this.stopping.signal.aborted) return IAC_RUNNER_REFUSALS.stopping;
    if (source.kind === "invalid") return IAC_RUNNER_REFUSALS.jitInvalidSource;
    if (this.hcv !== undefined) return this.hcv.refusal(region ?? (await this.region()));
    if (source.kind !== "role") return IAC_RUNNER_REFUSALS.jitInvalidSource;
    return stsRefusal(this.deps.vault, source.arn, () => this.deps.resolve("aws"), region);
  }

  /**
   * The credential of one child. `undefined`: no source is set and no usable credential is stored. With a source set it is a
   * fresh one or a throw with a fixed text.
   */
  async forRun(call: IacAwsCall): Promise<IacAwsCredential | undefined> {
    const { source } = this;
    const { jit, vault, platform } = this.deps;
    if (jit === undefined || source.kind === "off") {
      const env = await storedAwsEnv(vault);
      return env === undefined ? undefined : { env, release: nothingToRelease };
    }
    if (this.hcv !== undefined) {
      return this.hcv.mint(call, call.region ?? (await this.region()));
    }
    if (source.kind !== "role") throw new Error(IAC_RUNNER_REFUSALS.jitInvalidSource);
    const env = await mintAwsSession(
      {
        ...jit,
        vault,
        platform,
        resolveAws: () => this.deps.resolve("aws"),
        isStopping: () => this.stopping.signal.aborted,
      },
      source.arn,
      call,
    );
    return { env, release: nothingToRelease };
  }

  /**
   * What an approval says about the AWS credential its prepared child was given; `undefined` when that is the stored
   * one. The caller knows whether one was given: the grants of this moment do not say, the owner can change them.
   */
  note(): string | undefined {
    const { source } = this;
    if (source.kind === "role") return `temporary, from role ${source.arn}`;
    if (source.kind !== "vault") return undefined;
    const note = `temporary, from HashiCorp Vault ${source.path} at ${new URL(source.addr).host}`;
    // Said where the owner looks: a token that may not revoke would otherwise leave live AWS keys unnoticed.
    const left = this.hcv?.unreturned() ?? 0;
    return left === 0 ? note : `${note}; not yet revoked from earlier runs: ${String(left)}`;
  }

  /** From here no new credential is handed out, and a pause ends at once. */
  beginStop(): void {
    this.stopping.abort();
  }

  /** Waits, within a limit, for credentials being asked for or given back. */
  async settle(): Promise<void> {
    await this.hcv?.settle(STOP_WAIT_MS);
  }

  /** The stored region, else the one approved region when there is exactly one. */
  private async region(): Promise<string> {
    const { region } = await awsCredentialFacts(this.deps.vault);
    if (region !== "") return region;
    const approved = this.deps.grants().regions;
    return approved.length === 1 ? (approved[0] ?? "") : "";
  }
}
