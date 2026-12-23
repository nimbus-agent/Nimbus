import type { Database } from "bun:sqlite";
import type { Logger } from "pino";
import { bootGuard } from "../guard/guard-boot.ts";
import type { PlatformPaths } from "../platform/paths.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { flushHoneytokenSightings } from "./report.ts";
import { HoneytokenService } from "./service.ts";

/**
 * The boot of the two checks on what leaves the machine: honeytokens (I69), then the customer-data guard (I67).
 * Called once the index is open and before anything listens, syncs or writes an item. A guard salt that cannot be
 * written stops the boot; decoys that cannot be looked for do not, but are said in the log, `nimbus status` and doctor.
 */
export async function bootOutboundChecks(
  db: Database,
  vault: NimbusVault,
  { configDir, dataDir }: Pick<PlatformPaths, "configDir" | "dataDir">,
  sidecarStops: Array<() => void>,
  log: Logger,
): Promise<{ guardSalt: Uint8Array; honeytokens: HoneytokenService }> {
  const honeytokens = new HoneytokenService({ db, vault, dataDir });
  if ((await honeytokens.start()) === "off") {
    log.error(
      "honeytoken detection is off: the Vault could not be read, or does not hold the key the planted ones need",
    );
  }
  sidecarStops.push(flushHoneytokenSightings);
  return { guardSalt: await bootGuard(db, vault, configDir, sidecarStops, log), honeytokens };
}
