// packages/gateway/src/connectors/lazy-mesh/iac-runner/iac-jit-vault.ts
// A temporary AWS credential from HashiCorp Vault's AWS secrets engine for one iac child (Phase 12 Wave 5, invariant I68;
// static D54). "The Vault" here is Nimbus's own secret store; HashiCorp's product is always named in full. A credential with
// no session token belongs to an IAM user made for this one run: its lease is recorded before the child starts and revoked
// when the child is gone. A credential with one ends within the hour by itself, so its lease is left alone.
import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import type { IacVaultSource } from "../../../config/iac-aws-source.ts";
import { appendAuditEntry } from "../../../db/audit-chain.ts";
import { recordCredentialEgress } from "../../../egress/credential-egress.ts";
import { extensionProcessEnv } from "../../../extensions/spawn-env.ts";
import { type SpawnCaptureResult, spawnCapture } from "../../../platform/spawn-capture.ts";
import type { NimbusVault } from "../../../vault/nimbus-vault.ts";
import { asRecord } from "../../unknown-record.ts";
import { childAwsEnv, isVisible } from "../aws-child-env.ts";
import type { IacLease, IacLeaseRecord } from "./iac-jit-leases.ts";
import {
  type IacAwsCall,
  type IacAwsCredential,
  longestRunMs,
  MAX_SESSION_S,
  nothingToRelease,
  sessionSecondsFor,
} from "./iac-jit-session.ts";
import { IAC_RUNNER_REFUSALS } from "./iac-refusals.ts";

const READ_TIMEOUT_MS = 30_000;
const REVOKE_TIMEOUT_MS = 15_000;
const REVOKE_RETRY_MS = 2_000;
/** HashiCorp's own advice for a new IAM user's key, which AWS does not accept at once. */
const NEW_KEY_WAIT_MS = 10_000;
/** HashiCorp Vault's own default lease, 32 days. */
const DEFAULT_LEASE_MS = 32 * 24 * 3_600_000;
const LEASE_ID = /^\w[\w./-]{0,511}$/;

export interface IacVaultJitDeps {
  readonly source: IacVaultSource;
  readonly vault: NimbusVault;
  readonly db: Database;
  readonly platform: NodeJS.Platform;
  readonly leases: IacLeaseRecord;
  readonly resolveCli: () => string | undefined;
  /** May a child of an earlier gateway still be using its credential? */
  readonly mayHaveOrphans: () => boolean;
  /** Aborted when the gateway begins to stop. */
  readonly signal: AbortSignal;
  readonly run?: typeof spawnCapture;
  readonly now?: () => number;
  /** Test seam; production waits, or returns at once when `signal` aborts. */
  readonly wait?: (ms: number) => Promise<void>;
}

interface Answer {
  readonly id: string;
  readonly secret: string;
  readonly token?: string;
}

export class IacVaultJit {
  private readonly now: () => number;
  /** The leases of this process's own runs: the sweep leaves them alone. */
  private readonly held = new Set<string>();
  private readonly underWay = new Set<Promise<unknown>>();
  private sweeping = false;

  constructor(private readonly deps: IacVaultJitDeps) {
    this.now = deps.now ?? Date.now;
  }

  get host(): string {
    return new URL(this.deps.source.addr).host;
  }

  /** How many credentials of runs that are over are still waiting to be given back. */
  unreturned(): number {
    return this.deps.leases.read()?.filter((l) => !this.held.has(l.leaseId)).length ?? 0;
  }

  /** Why no credential can be asked for, seen without asking; `undefined` when one can. */
  async refusal(region: string): Promise<string | undefined> {
    if ((await this.token()) === undefined) return IAC_RUNNER_REFUSALS.hcvNoToken;
    if (this.deps.resolveCli() === undefined) return IAC_RUNNER_REFUSALS.hcvNoCli;
    if (region === "") return IAC_RUNNER_REFUSALS.hcvNoRegion;
    if (this.deps.leases.read() === undefined) return IAC_RUNNER_REFUSALS.hcvRecord;
    return undefined;
  }

  /** A credential for one child, or a throw with a fixed text. */
  mint(call: IacAwsCall, region: string): Promise<IacAwsCredential> {
    this.sweep();
    return this.track(this.mintOne(call, region));
  }

  private async mintOne(call: IacAwsCall, region: string): Promise<IacAwsCredential> {
    const refused = await this.refusal(region);
    if (refused !== undefined) throw new Error(refused);
    const seconds = sessionSecondsFor(call);
    if (seconds > MAX_SESSION_S) throw new Error(IAC_RUNNER_REFUSALS.jitTooLong);
    const requestId = `nimbus-${randomBytes(4).toString("hex")}`;
    const reply = await this.cli("vault.aws_creds", requestId, READ_TIMEOUT_MS, [
      "read",
      "-format=json",
      this.deps.source.path,
      `ttl=${String(seconds)}s`,
    ]);
    if (reply === undefined) throw new Error(IAC_RUNNER_REFUSALS.hcvNoToken);
    // The CLI's own words are never shown or logged, on either stream: one holds the credential.
    if (!reply.ok) {
      this.audit("credential.jit.mint", { ...this.facts(call), outcome: "failed", requestId });
      throw new Error(
        reply.code === null ? IAC_RUNNER_REFUSALS.hcvNoAnswer : IAC_RUNNER_REFUSALS.hcvRefused,
      );
    }
    return this.accept(call, region, requestId, reply.stdout);
  }

  /** From a readable lease id on, every way out but success gives the credential back. */
  private async accept(
    call: IacAwsCall,
    region: string,
    requestId: string,
    stdout: string,
  ): Promise<IacAwsCredential> {
    const body = parseJson(stdout);
    const leaseId = this.leaseIdOf(body);
    const data = asRecord(body?.["data"]);
    const revocable = !isVisible(sessionTokenOf(data));
    const seconds = body?.["lease_duration"];
    const lastsMs = typeof seconds === "number" && Number.isInteger(seconds) ? seconds * 1000 : 0;
    const release =
      leaseId === undefined || !revocable
        ? nothingToRelease
        : this.releaseOnce({
            leaseId,
            addr: this.deps.source.addr,
            ...(this.deps.source.namespace === undefined
              ? {}
              : { namespace: this.deps.source.namespace }),
            // An answer that does not say how long it lasts is kept on record for as long as it may.
            expiresAt: this.now() + (lastsMs > 0 ? lastsMs : DEFAULT_LEASE_MS),
          });
    const facts = { ...this.facts(call), requestId, leaseId, revocable };
    try {
      const answer = answerOf(data);
      const needMs = longestRunMs(call) + (revocable ? NEW_KEY_WAIT_MS : 0);
      if (leaseId === undefined || answer === undefined || lastsMs <= needMs) {
        this.audit("credential.jit.mint", { ...facts, outcome: "unusable" });
        throw new Error(IAC_RUNNER_REFUSALS.hcvUnusable);
      }
      this.audit("credential.jit.mint", {
        ...facts,
        outcome: "minted",
        expiresAt: this.now() + lastsMs,
      });
      if (revocable && !this.deps.signal.aborted) await this.wait(NEW_KEY_WAIT_MS);
      if (this.deps.signal.aborted) throw new Error(IAC_RUNNER_REFUSALS.stopping);
      const env = childAwsEnv(this.deps.platform, region, answer);
      return { env, release };
    } catch (e) {
      release();
      throw e;
    }
  }

  /** Records the lease (a throw here refuses the run, after giving it back) and returns its one-time release. */
  private releaseOnce(lease: IacLease): () => void {
    this.held.add(lease.leaseId);
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      void this.track(this.revoke(lease).finally(() => this.held.delete(lease.leaseId))).catch(
        () => undefined,
      );
    };
    try {
      this.deps.leases.add(lease);
    } catch {
      release();
      throw new Error(IAC_RUNNER_REFUSALS.hcvRecord);
    }
    return release;
  }

  /** Two tries, one when the gateway is stopping. What is not revoked stays recorded for the next sweep. */
  private async revoke(lease: IacLease): Promise<void> {
    let revoked = false;
    try {
      for (let attempt = 0; attempt < 2 && !revoked; attempt += 1) {
        if (attempt > 0) await this.wait(REVOKE_RETRY_MS);
        if (attempt > 0 && this.deps.signal.aborted) break;
        const requestId = `nimbus-${randomBytes(4).toString("hex")}`;
        const args = ["lease", "revoke", "-sync", lease.leaseId];
        const reply = await this.cli("vault.lease_revoke", requestId, REVOKE_TIMEOUT_MS, args);
        revoked = reply?.ok === true;
      }
      if (revoked) this.deps.leases.remove(new Set([lease.leaseId]));
    } finally {
      this.audit("credential.jit.revoke", {
        source: "vault",
        leaseId: lease.leaseId,
        outcome: revoked ? "revoked" : "failed",
      });
    }
  }

  /**
   * Gives back what an earlier gateway left, in the background, one sweep at a time. Nothing is touched while a child of
   * that gateway may still be running, and an entry of another server is kept: the stored token is not for it.
   */
  sweep(): void {
    if (this.sweeping || this.deps.signal.aborted) return;
    this.sweeping = true;
    const work = this.sweepOnce().finally(() => {
      this.sweeping = false;
    });
    void this.track(work).catch(() => undefined);
  }

  private async sweepOnce(): Promise<void> {
    const left = this.deps.leases.read()?.filter((l) => !this.held.has(l.leaseId)) ?? [];
    if (left.length === 0) return;
    const over = left.filter((l) => l.expiresAt <= this.now());
    this.deps.leases.remove(new Set(over.map((l) => l.leaseId)));
    if (this.deps.mayHaveOrphans()) return;
    const { addr, namespace } = this.deps.source;
    for (const lease of left) {
      if (over.includes(lease) || lease.addr !== addr || lease.namespace !== namespace) continue;
      if (this.deps.signal.aborted) return;
      await this.revoke(lease); // one at a time, so a stop ends the sweep between two leases
    }
  }

  /** Waits for requests and revocations under way, those they start included, at most `ms`. */
  async settle(ms: number): Promise<void> {
    if (this.underWay.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let late = false;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        late = true;
        resolve();
      }, ms);
    });
    while (this.underWay.size > 0 && !late) {
      await Promise.race([Promise.allSettled(this.underWay), limit]);
    }
    clearTimeout(timer);
  }

  private track<T>(work: Promise<T>): Promise<T> {
    const tracked = work.finally(() => this.underWay.delete(tracked));
    this.underWay.add(tracked);
    return tracked;
  }

  private wait(ms: number): Promise<void> {
    if (this.deps.wait !== undefined) return this.deps.wait(ms);
    const { signal } = this.deps;
    return new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done);
    });
  }

  /** The stored token; `undefined` when there is none a variable can carry (an empty one makes the CLI look for its own). */
  private async token(): Promise<string | undefined> {
    const stored = (await this.deps.vault.get("hashicorp_vault.token"))?.trim();
    return isVisible(stored) ? stored : undefined;
  }

  /** One command, after its egress row (I29); `undefined`, with nothing asked, when the token or the command is missing. */
  private async cli(
    method: "vault.aws_creds" | "vault.lease_revoke",
    requestId: string,
    timeoutMs: number,
    args: readonly string[],
  ): Promise<SpawnCaptureResult | undefined> {
    const token = await this.token();
    const bin = this.deps.resolveCli();
    if (token === undefined || bin === undefined) return undefined;
    // A stop can begin while the token is read; what is given back is given back even then.
    if (method === "vault.aws_creds" && this.deps.signal.aborted) {
      throw new Error(IAC_RUNNER_REFUSALS.stopping);
    }
    const { addr, namespace } = this.deps.source;
    recordCredentialEgress(this.deps.db, {
      method,
      sourceId: requestId,
      host: this.host,
      now: this.now(),
    });
    return (this.deps.run ?? spawnCapture)([bin, ...args], {
      env: extensionProcessEnv({
        VAULT_ADDR: addr,
        VAULT_TOKEN: token,
        ...(namespace === undefined ? {} : { VAULT_NAMESPACE: namespace }),
        VAULT_MAX_RETRIES: "0",
        // The row names the host that was asked, so an answer that points elsewhere is not followed.
        VAULT_DISABLE_REDIRECTS: "true",
      }),
      timeoutMs,
    });
  }

  private leaseIdOf(body: Record<string, unknown> | undefined): string | undefined {
    const id = body?.["lease_id"];
    if (typeof id !== "string" || !LEASE_ID.test(id)) return undefined;
    return id.includes(`${this.deps.source.path}/`) ? id : undefined;
  }

  private facts(call: IacAwsCall): Record<string, unknown> {
    return { source: "vault", toolId: call.toolId, path: this.deps.source.path, host: this.host };
  }

  private audit(actionType: string, facts: Record<string, unknown>): void {
    appendAuditEntry(this.deps.db, {
      actionType,
      hitlStatus: "not_required",
      actionJson: JSON.stringify(facts),
      timestamp: this.now(),
    });
  }
}

/** An STS credential's session token; servers before 1.16 call it `security_token` only. */
const sessionTokenOf = (data: Record<string, unknown> | undefined): unknown =>
  data?.["session_token"] ?? data?.["security_token"];

function parseJson(text: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function answerOf(data: Record<string, unknown> | undefined): Answer | undefined {
  const id = data?.["access_key"];
  const secret = data?.["secret_key"];
  const token = sessionTokenOf(data);
  if (!isVisible(id) || !isVisible(secret)) return undefined;
  if (token === null || token === undefined) return { id, secret };
  return isVisible(token) ? { id, secret, token } : undefined;
}
