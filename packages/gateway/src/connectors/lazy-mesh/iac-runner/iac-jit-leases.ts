// packages/gateway/src/connectors/lazy-mesh/iac-runner/iac-jit-leases.ts
// The record of the HashiCorp Vault leases that still have to be revoked (invariant I68), so a gateway that dies does not
// lose track of a live AWS key. It holds lease ids, never a credential. Every change is one synchronous read, change and
// atomic rename: nothing read is kept across an `await`. A record that cannot be read is never overwritten.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { asRecord } from "../../unknown-record.ts";

export interface IacLease {
  readonly leaseId: string;
  readonly addr: string;
  readonly namespace?: string;
  readonly expiresAt: number;
}

function parseLease(v: unknown): IacLease | undefined {
  const r = asRecord(v);
  const leaseId = r?.["leaseId"];
  const addr = r?.["addr"];
  const namespace = r?.["namespace"];
  const expiresAt = r?.["expiresAt"];
  if (typeof leaseId !== "string" || typeof addr !== "string") return undefined;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return undefined;
  if (namespace === undefined) return { leaseId, addr, expiresAt };
  return typeof namespace === "string" ? { leaseId, addr, namespace, expiresAt } : undefined;
}

export class IacLeaseRecord {
  constructor(private readonly file: string) {}

  /** Every recorded lease; `undefined` when the record exists and cannot be read. */
  read(): IacLease[] | undefined {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      if (!Array.isArray(parsed)) return undefined;
      const out: IacLease[] = [];
      for (const entry of parsed as unknown[]) {
        const lease = parseLease(entry);
        if (lease === undefined) return undefined;
        out.push(lease);
      }
      return out;
    } catch (e) {
      return (e as { code?: unknown }).code === "ENOENT" ? [] : undefined;
    }
  }

  /** Throws when the lease could not be recorded. */
  add(lease: IacLease): void {
    const cur = this.read();
    if (cur === undefined) throw new Error("iac: the lease record cannot be read");
    this.write([...cur.filter((l) => l.leaseId !== lease.leaseId), lease]);
  }

  /** Best effort: a lease left behind is revoked again, which does nothing. */
  remove(leaseIds: ReadonlySet<string>): void {
    const cur = this.read();
    if (cur === undefined || !cur.some((l) => leaseIds.has(l.leaseId))) return;
    try {
      this.write(cur.filter((l) => !leaseIds.has(l.leaseId)));
    } catch {
      // stays recorded
    }
  }

  private write(leases: readonly IacLease[]): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(leases), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  }
}
