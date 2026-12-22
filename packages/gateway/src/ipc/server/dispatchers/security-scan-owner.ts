// The secret scan is the owner's (I63's owner read kinds: `cli`, `ui`, `editor`). Its results carry
// each finding's context snippet, so — like `agents.security` — they are sent to the connection that
// asked and to no other, and only that connection may cancel its scan.
import { isOwnerReadKind } from "../../_lib/owner-kinds.ts";
import type { ClientKind } from "../client-kind.ts";
import { RpcMethodError } from "../rpc-error.ts";

/** Refuses a scan or a cancel from any connection that is not the owner's own surface. */
export function requireSecurityScanCaller(method: string, kind: ClientKind): void {
  if (isOwnerReadKind(kind)) return;
  throw new RpcMethodError(
    -32000,
    `ERR_SECURITY_FORBIDDEN_CLIENT: ${method} is served only to the owner's own surfaces (the CLI, the desktop and the editor), on a connection that declared its kind`,
  );
}

const ENDS_JOB: ReadonlySet<string> = new Set(["security.scanDone", "security.scanError"]);

/** Which connection started each running scan. */
export class SecurityScanOwners {
  private readonly owners = new Map<string, string>();
  /** Jobs that ended before their id was recorded (a scan can finish before `security.scan` replies). */
  private readonly ended = new Set<string>();

  /**
   * The scan's notifier: every notification goes to `clientId` alone (a context with no per-client
   * send drops it, never broadcasts it), and the job's end forgets its owner.
   */
  notifierFor(
    clientId: string,
    send:
      | ((clientId: string, method: string, params: Record<string, unknown>) => boolean)
      | undefined,
  ): (method: string, params: Record<string, unknown>) => void {
    return (method, params) => {
      send?.(clientId, method, params);
      if (!ENDS_JOB.has(method)) return;
      const jobId = params["jobId"];
      if (typeof jobId !== "string") return;
      if (this.owners.delete(jobId)) return;
      this.ended.add(jobId);
    };
  }

  record(jobId: string, clientId: string): void {
    if (this.ended.delete(jobId)) return;
    this.owners.set(jobId, clientId);
  }

  mayCancel(jobId: string, clientId: string): boolean {
    return this.owners.get(jobId) === clientId;
  }

  get size(): number {
    return this.owners.size + this.ended.size;
  }
}
