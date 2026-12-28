/** `nimbus doctor` lines for extensions, their registries and trust feed, and connector migrations. */

import type { IPCClient } from "../../ipc-client/index.ts";
import {
  doctorExtensionsLines,
  doctorMigrationLines,
  doctorRegistryLines,
  doctorTrustLines,
} from "../extension-doctor-format.ts";
import { doctorObservationLines } from "../extension-observation-format.ts";
import { askGateway, printReport } from "./rpc-check.ts";

/**
 * Installed extensions without a current run approval: one `[warn]` (exit 1) naming them, silent
 * when there are none or the extension runtime is off. Quiet on an older gateway (-32601); any other
 * failure is a `[warn]`.
 */
export async function doctorPrintExtensions(client: Pick<IPCClient, "call">): Promise<number> {
  const answer = await askGateway("Extensions: status check failed", () =>
    client.call<unknown>("extension.list", { includeRequires: true }),
  );
  if (!answer.answered) return answer.exit;
  return printReport("Extensions", () => doctorExtensionsLines(answer.raw));
}

/**
 * `[warn]` (exit 1) per extension whose observed network went beyond what it declared, from the
 * findings `extension.audit` returns. Counts only. Quiet on an older gateway (-32601); any other
 * failure is a `[warn]`.
 */
export async function doctorPrintExtensionObservation(
  client: Pick<IPCClient, "call">,
): Promise<number> {
  const answer = await askGateway("Extensions: network observation check failed", () =>
    client.call<unknown>("extension.audit", {}),
  );
  if (!answer.answered) return answer.exit;
  return printReport("Extensions", () => doctorObservationLines(answer.raw));
}

/**
 * Extension registries: a `[warn]` (exit 1) for installed extensions whose source registry is no
 * longer configured, and for registries whose index is older than 30 days. Silent when no registry
 * is configured and no extension came from one. Quiet on an older gateway (-32601); any other
 * failure is a `[warn]`.
 */
export async function doctorPrintRegistries(client: Pick<IPCClient, "call">): Promise<number> {
  const answer = await askGateway("Extension registries: status check failed", async () => ({
    registries: await client.call<unknown>("registry.list", {}),
    extensions: await client.call<unknown>("extension.list", {}),
  }));
  if (!answer.answered) return answer.exit;
  const { registries, extensions } = answer.raw as { registries: unknown; extensions: unknown };
  return printReport("Extension registries", () => doctorRegistryLines(registries, extensions));
}

/**
 * The Nimbus trust feed (trust layer): a `[warn]` (exit 1) when a configured feed was last updated
 * more than 7 days ago, since revocations published after that have not reached this machine.
 * Silent when the build has no feed configured, and quiet on an older gateway (-32601).
 */
export async function doctorPrintTrust(client: Pick<IPCClient, "call">): Promise<number> {
  const answer = await askGateway("Trust feed: status check failed", () =>
    client.call<unknown>("trust.status", {}),
  );
  if (!answer.answered) return answer.exit;
  return printReport("Trust feed", () => doctorTrustLines(answer.raw));
}

/**
 * Connector migrations (Readwise unbundling spec § 7.2): a `[warn]` (exit 1) for one awaiting the
 * owner's answer or one that failed, a quiet `[info]` for one the owner declined. Silent with none.
 * Quiet on an older gateway (-32601); any other failure is a `[warn]`.
 */
export async function doctorPrintMigrations(client: Pick<IPCClient, "call">): Promise<number> {
  const answer = await askGateway("Connector migration: status check failed", () =>
    client.call<unknown>("migration.list", {}),
  );
  if (!answer.answered) return answer.exit;
  return printReport("Connector migration", () => doctorMigrationLines(answer.raw));
}
