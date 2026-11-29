import { stringArrayOrEmpty } from "../lib/approval-broadcast.ts";

const list = (v: readonly string[]): string => (v.length === 0 ? "none" : v.join(", "));

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

/** One `toolgen.list` entry, mirroring the gateway's `toListEntry` wire shape. Never a credential. */
export interface ToolListEntry {
  readonly toolId: string;
  readonly toolName: string;
  readonly description: string;
  readonly approvedHosts: readonly string[];
  readonly credentialHosts: readonly string[];
  readonly approvedAt: number;
  /** Whether this is a PERSISTED tool (survives a gateway restart) vs an ephemeral one. */
  readonly saved: boolean;
  /** A saved tool whose credentialed hosts have no CURRENT Vault binding -- true after every
   * restart until the owner re-binds with `nimbus tool credential set` (spec § 8.3/8.4). Always
   * `false` for an ephemeral tool. */
  readonly needsCredentials: boolean;
  /** Why a SAVED tool is not currently loadable (`signature_mismatch`, `pubkey_rotated`, ...) --
   * `null` for a healthy saved tool and for every ephemeral one. */
  readonly disabledReason: string | null;
}

export function toToolListEntry(raw: unknown): ToolListEntry | undefined {
  const r = asRecord(raw);
  const toolId = typeof r["toolId"] === "string" ? r["toolId"] : undefined;
  const toolName = typeof r["toolName"] === "string" ? r["toolName"] : undefined;
  const description = typeof r["description"] === "string" ? r["description"] : undefined;
  if (toolId === undefined || toolName === undefined || description === undefined) {
    return undefined;
  }
  const approvedAt = typeof r["approvedAt"] === "number" ? r["approvedAt"] : 0;
  return {
    toolId,
    toolName,
    description,
    approvedHosts: stringArrayOrEmpty(r["approvedHosts"]),
    credentialHosts: stringArrayOrEmpty(r["credentialHosts"]),
    approvedAt,
    // Malformed/absent degrades to the SAFER, less-alarming reading for each field: not saved,
    // not needing a credential, no disabled reason -- an older or malformed gateway response must
    // not manufacture a health warning nobody sent.
    saved: r["saved"] === true,
    needsCredentials: r["needsCredentials"] === true,
    disabledReason: typeof r["disabledReason"] === "string" ? r["disabledReason"] : null,
  };
}

/**
 * The one-line health annotation a listed tool carries, or the empty string when it is healthy.
 * Disabled outranks needs-credentials: a disabled tool cannot run whatever its credentials say, so
 * naming the recoverable problem first would point the reader at the wrong fix.
 */
function healthSuffix(e: ToolListEntry): string {
  if (e.disabledReason !== null) return `  [DISABLED: ${e.disabledReason}]`;
  if (e.needsCredentials) return "  [needs credentials -- nimbus tool credential set]";
  return "";
}

/**
 * Render `nimbus tool list`'s plain-text form. Never renders a credential VALUE — the wire shape
 * this reads from carries only host names for `credentialHosts`, never a token/header/password.
 */
export function renderToolList(entries: readonly ToolListEntry[]): string {
  if (entries.length === 0) {
    return "No active generated tools.\n";
  }
  return `${entries
    .map((e) => {
      const approvedAt = new Date(e.approvedAt);
      const when = Number.isFinite(approvedAt.getTime())
        ? approvedAt.toISOString()
        : `unknown (${String(e.approvedAt)})`;
      const kind = e.saved ? "saved" : "ephemeral";
      const health = healthSuffix(e);
      return (
        `  ${e.toolId}  ${e.toolName} — ${e.description}  (${kind})${health}\n` +
        `      hosts: ${list(e.approvedHosts)}  credential hosts: ${list(e.credentialHosts)}  approved: ${when}`
      );
    })
    .join("\n")}\n`;
}
