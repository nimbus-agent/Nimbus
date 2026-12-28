/** The engine's public face, as the IPC layer and boot see it, and what it is built from. */

import type { Database } from "bun:sqlite";
import type { Logger } from "pino";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import type { ContinuityEntry } from "../continuity/continuity-table.ts";
import type { ReachRunner } from "../extension-reach.ts";
import type { ExtensionRunGrantEnv } from "../extension-run-grants.ts";
import type { BuiltinRegistryConfig } from "../registry/builtin-registry.ts";
import type { RegistryFetchDeps } from "../registry/registry-fetch.ts";
import type { MigrationAcceptOrigin, MigrationConsent } from "./migration-consent.ts";
import type { MigrationRow } from "./migration-store.ts";

export interface MigrationEngine {
  /** Boot: prepare every configured continuity entry with no approved or declined row. */
  evaluate(): Promise<void>;
  /**
   * `nimbus connector migrate retry`: like `evaluate`, and also re-prepares a DECLINED row (spec
   * § 7.2 step 6, "the command to change their mind, which re-runs Prepare"). Approved rows stay.
   */
  retry(): Promise<void>;
  /** `origin` is recorded in the consent payload (I46's audit field); absent means not the renderer. */
  accept(
    id: string,
    consent: MigrationConsent,
    origin?: MigrationAcceptOrigin,
  ): Promise<MigrationRow>;
  decline(id: string): MigrationRow;
  list(): readonly MigrationRow[];
}

/** What the engine is built from. */
export interface MigrationEngineBaseDeps {
  readonly db: Database;
  readonly vault: NimbusVault;
  /** Staging lives under `<dataDir>/migrations/<migration id>/`. */
  readonly dataDir: string;
  readonly extensionsDir: string;
  readonly fetch: Omit<RegistryFetchDeps, "db" | "builtin">;
  /** Absent means the baked `BUILTIN_REGISTRY`; `null` means none (evaluate is then a no-op). */
  readonly builtin?: BuiltinRegistryConfig | null;
  /** Absent means the production `CONTINUITY_TABLE`. */
  readonly continuityTable?: readonly ContinuityEntry[];
  /**
   * Whether a legacy service id is still a bundled connector compiled into this gateway. Absent
   * means the real bundled registry. Such an entry is skipped entirely, so bundled sync and
   * extension sync never both run for one account (spec § 5).
   */
  readonly isBundledConnector?: (serviceId: string) => boolean;
  readonly env: ExtensionRunGrantEnv;
  /** `[extensions] runtime` (and not demo-rooted). `false` refuses accept before the prompt. */
  readonly runtimeEnabled: boolean;
  readonly sandbox: ReachRunner;
  /** The extension sync registrar (PR 3). */
  readonly extensionSync: { refresh(extensionId: string): void };
  /**
   * The sync scheduler: `resume` clears `paused` AND transitions health; `pause` sets it and
   * records the reason; `syncableFor` is how accept checks that the extension took over the LEGACY
   * id (never its own `ext_` id), and whose `preflight` decides between the two.
   */
  readonly scheduler: {
    resume(serviceId: string): void;
    pause(serviceId: string, reason?: string): void;
    syncableFor(serviceId: string): { preflight?: () => string | null } | undefined;
  };
  readonly now: () => number;
  readonly newId?: () => string;
  readonly logger?: Pick<Logger, "info" | "warn">;
}
