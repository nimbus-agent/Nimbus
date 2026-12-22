import type { IPCClient } from "../ipc-client/index.ts";
import { declareCliClientKind } from "./declare-client-kind.ts";

/** What `nimbus status` and `nimbus doctor` say about planted decoys (I69). */
export interface HoneytokenNotice {
  readonly detection: string;
  readonly planted: number;
  readonly openAlerts: number;
}

/** `null`: this gateway has no honeytokens (an older one), or could not say. */
export async function readHoneytokenNotice(
  client: Pick<IPCClient, "call">,
): Promise<HoneytokenNotice | null> {
  try {
    await declareCliClientKind(client);
    const r: unknown = await client.call("honeytoken.status", {});
    if (typeof r !== "object" || r === null) return null;
    const { detection, planted, openAlerts } = r as Record<string, unknown>;
    return typeof detection === "string" &&
      typeof planted === "number" &&
      typeof openAlerts === "number"
      ? { detection, planted, openAlerts }
      : null;
  } catch {
    return null;
  }
}

/** The lines that need the owner's attention; none when there is nothing to say. */
export function honeytokenNoticeLines(n: HoneytokenNotice | null): string[] {
  if (n === null) return [];
  const lines: string[] = [];
  if (n.openAlerts > 0) {
    lines.push(
      `HONEYTOKEN ALERT: a planted credential was used (${String(n.openAlerts)} open) - run: nimbus honeytoken alerts`,
    );
  }
  if (n.detection === "off") {
    lines.push(
      "Honeytoken detection is OFF: the Vault no longer holds its key - run: nimbus honeytoken list",
    );
  }
  return lines;
}
