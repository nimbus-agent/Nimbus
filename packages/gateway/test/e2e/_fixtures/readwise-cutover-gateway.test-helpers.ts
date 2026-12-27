// One gateway per describe of the Readwise cutover e2e: its directories, Vault keys, boot and reads.

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evictPublisherKey } from "../../../src/extensions/publisher-keys.ts";
import { proveClient } from "../../../src/ipc/testing/prove-connection.test-helpers.ts";
import type { PlatformPaths } from "../../../src/platform/paths.ts";
import { testProfileFolders } from "../../../src/testing/platform-folders.ts";
import { createNimbusVault } from "../../../src/vault/factory.ts";
import { RUNNER } from "./confined-spawn.test-helpers.ts";
import {
  PUBLISHER_ID,
  RESTING_CURSOR,
  SEEDED_ITEMS,
} from "./readwise-cutover-fixture.test-helpers.ts";
import {
  EXT_KEY,
  LEGACY,
  LEGACY_KEY,
  restoreHeldKeys,
} from "./readwise-vault-restore.test-helpers.ts";
import { TestIpcClient, untilResolved as until } from "./scripted-ipc-client.test-helpers.ts";

export type RowView = { id: string; state: string; error: string | null; [k: string]: unknown };
type StatusRow = {
  serviceId: string;
  status: string;
  healthState: string;
  lastError: string | null;
  itemCount: number;
  [k: string]: unknown;
};
type ItemRow = { id: string; type: string; external_id: string; title: string };
type EgressRow = { sourceType: string; destination: string; method: string };

/** The keys a describe touches in the Vault; on macOS/Linux that Vault is machine-global. */
const TOUCHED_KEYS = [LEGACY_KEY, EXT_KEY];

export class Gateway {
  readonly tmp: string;
  readonly paths: PlatformPaths;
  client = new TestIpcClient();
  log = "";
  /** The action type of every consent request the harness client answered. */
  readonly consentAsked: string[] = [];
  readonly consentPrompts: string[] = [];
  private proc: ReturnType<typeof Bun.spawn> | undefined;
  private priorVault = new Map<string, string | null>();

  constructor(tag: string) {
    this.tmp = mkdtempSync(join(tmpdir(), `nimbus-rwcut-${tag}-`));
    this.paths = {
      ...testProfileFolders(join(this.tmp, "config"), join(this.tmp, "data")),
      logDir: join(this.tmp, "logs"),
      socketPath:
        process.platform === "win32"
          ? `\\\\.\\pipe\\nimbus-rwcut-${tag}-${process.pid}-${randomUUID().slice(0, 8)}`
          : join(this.tmp, "gw.sock"),
      extensionsDir: join(this.tmp, "extensions"),
      tempDir: join(this.tmp, "tmp"),
      sandboxDir: join(this.tmp, "sandbox"),
    };
    for (const d of [this.paths.configDir, this.paths.dataDir]) mkdirSync(d, { recursive: true });
  }

  /** Records and clears the keys this describe touches, so it starts from a known Vault. */
  async holdVault(): Promise<void> {
    const vault = await createNimbusVault(this.paths);
    for (const key of TOUCHED_KEYS) {
      this.priorVault.set(key, await vault.get(key));
      await vault.delete(key);
    }
  }

  async vaultGet(key: string): Promise<string | null> {
    return (await createNimbusVault(this.paths)).get(key);
  }

  /** Boots the runner (one data dir across boots) and connects the harness client. */
  async boot(fixtureEnv: Record<string, string>, answerConsent: boolean): Promise<void> {
    this.log = "";
    this.proc = Bun.spawn(["bun", RUNNER], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...(process.env as Record<string, string>),
        NIMBUS_E2E_PATHS_JSON: JSON.stringify(this.paths),
        ...fixtureEnv,
        NIMBUS_SKIP_EMBEDDING_RUNTIME: "1",
        NIMBUS_NOTIFICATIONS: "off",
      },
    });
    const collect = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
      const decoder = new TextDecoder();
      for await (const chunk of stream) this.log += decoder.decode(chunk);
    };
    void collect(this.proc.stderr as ReadableStream<Uint8Array>);
    void collect(this.proc.stdout as ReadableStream<Uint8Array>);
    try {
      await until(
        async () => (this.log.includes("[gateway] ready (e2e)") ? true : undefined),
        "gateway bind",
      );
    } catch (e) {
      throw this.withLog(e);
    }
    this.client = new TestIpcClient();
    await this.client.connect(this.paths.socketPath);
    await proveClient(this.client, this.paths.socketPath, this.paths.dataDir); // I62
    if (answerConsent) {
      this.client.onNotification("consent.request", (params) => {
        this.consentAsked.push(String(params["actionType"] ?? "unknown"));
        this.consentPrompts.push(String(params["prompt"] ?? ""));
        void this.client
          .call("consent.respond", { requestId: params["requestId"], approved: true })
          .catch(() => {});
      });
    }
  }

  async stop(): Promise<void> {
    this.client.clearNotificationHandlers();
    this.client.close();
    this.proc?.kill();
    await this.proc?.exited.catch(() => {});
    this.proc = undefined;
  }

  /**
   * Stops the gateway, restores ONLY the Vault keys `holdVault` recorded (a setup failure before
   * it touches nothing), evicts the per-run publisher key and removes the temp dirs. A real value
   * that could not be put back fails the run, naming the key.
   */
  async dispose(): Promise<void> {
    await this.stop();
    let restoreError: unknown;
    if (this.priorVault.size > 0) {
      try {
        await restoreHeldKeys(await createNimbusVault(this.paths), this.priorVault);
      } catch (e) {
        restoreError = e;
      }
    }
    try {
      await evictPublisherKey(await createNimbusVault(this.paths), PUBLISHER_ID);
    } catch {
      /* best-effort -- the publisher id is unique to this run */
    }
    try {
      rmSync(this.tmp, { recursive: true, force: true });
    } catch {
      /* Windows handle race; harmless */
    }
    if (restoreError !== undefined) throw restoreError;
  }

  withLog(e: unknown): Error {
    return new Error(
      `${e instanceof Error ? e.message : String(e)}\n--- gateway output (tail) ---\n${this.log.slice(-8000)}`,
    );
  }

  async call<T>(method: string, params: unknown): Promise<T> {
    try {
      return await this.client.call<T>(method, params);
    } catch (e) {
      throw this.withLog(e);
    }
  }

  /** Read-only, from the gateway's own SQLite file (the gateway keeps its write connection). */
  query<T>(sql: string, ...params: string[]): T[] {
    const db = new Database(join(this.paths.dataDir, "nimbus.db"), { readonly: true });
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      return db.query(sql).all(...params) as T[];
    } finally {
      db.close();
    }
  }

  items(service: string): ItemRow[] {
    return this.query<ItemRow>(
      "SELECT id, type, external_id, title FROM item WHERE service = ? ORDER BY id",
      service,
    );
  }

  storedCursor(service: string): string | null {
    const row = this.query<{ cursor: string | null }>(
      "SELECT cursor FROM scheduler_state WHERE service_id = ?",
      service,
    )[0];
    return row?.cursor ?? null;
  }

  async egress(): Promise<EgressRow[]> {
    return (await this.call<{ rows: EgressRow[] }>("egress.list", { limit: 10_000 })).rows;
  }

  async syncRuns(destination: string): Promise<number> {
    return (await this.egress()).filter(
      (r) => r.destination === destination && r.method === "sync.run",
    ).length;
  }

  async status(service: string): Promise<StatusRow> {
    return this.call<StatusRow>("connector.status", { serviceId: service });
  }

  async migrations(): Promise<RowView[]> {
    return (await this.call<{ migrations: RowView[] }>("migration.list", {})).migrations;
  }

  async installedIds(): Promise<string[]> {
    const out = await this.call<unknown>("extension.list", {});
    const list = Array.isArray(out) ? out : ((out as { extensions?: unknown[] }).extensions ?? []);
    return list.map((e) => String((e as { id?: unknown }).id ?? ""));
  }
}

export const itemKeys = (rows: ItemRow[]): string[] =>
  rows.map((r) => `${r.type} ${r.external_id}`).sort();

/** The bundled-style state an upgrading user has: items and a scheduler row on the resting cursor. */
export function legacySeed(nextSyncAt: number): string {
  const now = Date.now();
  return JSON.stringify({
    serviceId: LEGACY,
    items: SEEDED_ITEMS,
    scheduler: {
      cursor: RESTING_CURSOR,
      intervalMs: 600_000,
      lastSyncAt: now - 900_000,
      nextSyncAt,
    },
  });
}
