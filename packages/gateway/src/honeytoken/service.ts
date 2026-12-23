import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { NotificationService } from "../platform/types.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { HONEYTOKEN_NAMES, type HoneytokenKind, newDecoy } from "./decoy.ts";
import { honeytokenHash, setActiveHoneytokens } from "./match.ts";
import {
  type GitExitCode,
  HoneytokenFileError,
  removeDecoyLines,
  resolvePlantFile,
  runGitExitCode,
  writeDecoyLines,
} from "./plant-file.ts";
import { bindHoneytokenSink, flushHoneytokenSightings, type HoneytokenSighting } from "./report.ts";
import { createHoneytokenSalt, readHoneytokenSalt, saltCheckOf, saltMatches } from "./salt.ts";
import {
  acknowledgeAlert,
  activeValues,
  deleteHoneytoken,
  getHoneytokenAlert,
  type HoneytokenAlertRow,
  type HoneytokenRow,
  insertHoneytoken,
  listHoneytokenAlerts,
  listHoneytokens,
  openHoneytokenAlertCount,
  recordSightings,
  retireHoneytoken,
  saltChecks,
} from "./store.ts";

/** One OS notification per decoy in this long, however often it is seen. */
export const HONEYTOKEN_NOTIFY_EVERY_MS = 10 * 60 * 1000;

/** While the Vault cannot be read, it is tried again this often. */
export const HONEYTOKEN_RETRY_MS = 60 * 1000;

/** `off`: decoys are registered but cannot be looked for, and the status says so. */
export type HoneytokenDetection = "none_planted" | "on" | "off";

export class HoneytokenServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HoneytokenServiceError";
  }
}

export interface PlantResult {
  readonly file: string;
  readonly planted: readonly { id: string; kind: HoneytokenKind; names: readonly string[] }[];
}

export interface RemoveResult {
  readonly id: string;
  readonly file: string;
  readonly removedLines: number;
  readonly keptNames: readonly string[];
  /** The file could not be changed; the decoy is forgotten all the same. */
  readonly fileProblem?: string;
}

export interface HoneytokenServiceDeps {
  readonly db: Database;
  readonly vault: NimbusVault;
  /** Nimbus's own data folder: a file that is being rewritten has its copy there. */
  readonly dataDir: string;
  readonly git?: GitExitCode;
  readonly now?: () => number;
  readonly retryMs?: number;
}

/** Plants, forgets and looks for decoys. One per gateway, started before anything listens or syncs. */
export class HoneytokenService {
  private salt: Uint8Array | undefined;
  private saltReady: Promise<Uint8Array> | undefined;
  private state: HoneytokenDetection = "none_planted";
  /** The Vault could not be read, which says nothing about the key: it is read again on the next request and by a timer. */
  private vaultUnread = false;
  private loading: Promise<unknown> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private readonly notifiedAt = new Map<string, number>();
  private readonly now: () => number;
  private notifications: NotificationService | undefined;

  constructor(private readonly deps: HoneytokenServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Loads the decoys and binds the reporter. A Vault that cannot be read turns detection off, not the gateway. */
  async start(): Promise<HoneytokenDetection> {
    bindHoneytokenSink((sightings) => this.record(sightings));
    return this.load();
  }

  /** Reads the Vault again when the last read failed. What was reported since the start stays queued. */
  async recover(): Promise<void> {
    if (!this.vaultUnread) return;
    // One read for all who wait: a second caller must not go on before the answer is known.
    this.loading ??= this.load().finally(() => {
      this.loading = undefined;
    });
    await this.loading;
  }

  /** Nothing tells the gateway that a locked Vault was opened, and a decoy may be used before anyone asks. */
  private retryLater(): void {
    clearTimeout(this.retry);
    this.retry = setTimeout(() => {
      // The index is closed when the gateway is stopping; then there is nothing left to look for.
      void this.recover().catch(() => undefined);
    }, this.deps.retryMs ?? HONEYTOKEN_RETRY_MS);
    this.retry.unref();
  }

  private async load(): Promise<HoneytokenDetection> {
    const checks = saltChecks(this.deps.db);
    if (checks.length === 0) {
      this.refresh();
      return this.state;
    }
    let unread = false;
    const salt = await readHoneytokenSalt(this.deps.vault).catch(() => {
      unread = true;
      return undefined;
    });
    this.vaultUnread = unread;
    if (unread) this.retryLater();
    if (salt === undefined || !saltMatches(salt, checks)) {
      this.state = "off";
      setActiveHoneytokens(undefined);
      return this.state;
    }
    this.salt = salt;
    this.refresh();
    return this.state;
  }

  /** The notifier is built after the index is open; a sighting before then still raises its alert. */
  bindNotifications(notifications: NotificationService): void {
    this.notifications = notifications;
  }

  /** For tests. At shutdown the gateway only flushes: a sync that is still running must stay checked. */
  stop(): void {
    clearTimeout(this.retry);
    flushHoneytokenSightings();
    bindHoneytokenSink(undefined);
    setActiveHoneytokens(undefined);
  }

  detection(): HoneytokenDetection {
    return this.state;
  }

  list(): HoneytokenRow[] {
    return listHoneytokens(this.deps.db);
  }

  alerts(includeAcknowledged: boolean): HoneytokenAlertRow[] {
    flushHoneytokenSightings();
    return listHoneytokenAlerts(this.deps.db, includeAcknowledged);
  }

  alert(id: number): HoneytokenAlertRow | undefined {
    return getHoneytokenAlert(this.deps.db, id);
  }

  openAlertCount(): number {
    flushHoneytokenSightings();
    return openHoneytokenAlertCount(this.deps.db);
  }

  /** False when the decoy was seen again since `alert` was read: the owner has not been told of that one. */
  acknowledge(alert: Pick<HoneytokenAlertRow, "id" | "count">): boolean {
    flushHoneytokenSightings();
    return acknowledgeAlert(this.deps.db, alert, this.now());
  }

  async plant(file: string, kinds: readonly HoneytokenKind[]): Promise<PlantResult> {
    await this.recover();
    this.assertVaultRead();
    if (this.state === "off") {
      throw new HoneytokenServiceError(
        "honeytoken detection is off: the Vault no longer holds the key the planted ones were stored with. Remove them first (nimbus honeytoken list)",
      );
    }
    const path = await resolvePlantFile(file, this.deps.git ?? runGitExitCode);
    const salt = await this.plantSalt();
    const decoys = kinds.map((kind) => ({
      id: randomBytes(4).toString("hex"),
      kind,
      values: newDecoy(kind),
    }));
    // Registered before the file is written: a decoy on disk is always one that is looked for.
    for (const d of decoys) {
      insertHoneytoken(
        this.deps.db,
        { id: d.id, kind: d.kind, file: path, plantedAt: this.now(), saltCheck: saltCheckOf(salt) },
        d.values.map((v) => ({ part: v.part, hash: bytesToHex(honeytokenHash(salt, v.value)) })),
      );
    }
    try {
      writeDecoyLines(
        path,
        decoys.flatMap((d) => d.values),
      );
    } catch (e) {
      for (const d of decoys) deleteHoneytoken(this.deps.db, d.id);
      throw e;
    }
    this.refresh();
    return {
      file: path,
      planted: decoys.map(({ id, kind, values }) => ({
        id,
        kind,
        names: values.map((v) => v.name),
      })),
    };
  }

  private assertVaultRead(): void {
    if (!this.vaultUnread) return;
    throw new HoneytokenServiceError(
      "honeytoken detection is off: the Vault could not be read. Unlock it and try again; the planted ones are still good, so do not delete them",
    );
  }

  /** `undefined`: no such decoy. Throws while the Vault cannot be read: its key may still be good. */
  async remove(id: string): Promise<RemoveResult | undefined> {
    await this.recover();
    this.assertVaultRead();
    const token = listHoneytokens(this.deps.db).find((t) => t.id === id);
    if (token === undefined) return undefined;
    const values = activeValues(this.deps.db).filter((v) => v.honeytokenId === id);
    const hashes = new Set(values.map((v) => v.hash));
    const salt = this.salt;
    let lines = { removed: 0, kept: [] as readonly string[] };
    let fileProblem: string | undefined;
    const names = values.map((v) => HONEYTOKEN_NAMES[v.part]);
    try {
      if (salt === undefined) {
        throw new HoneytokenFileError(
          `the Vault no longer holds the key that tells a decoy from your own value; delete ${names.join(" and ")} by hand`,
        );
      }
      lines = removeDecoyLines(
        token.file,
        names,
        (value) => hashes.has(bytesToHex(honeytokenHash(salt, value))),
        this.deps.dataDir,
      );
    } catch (e) {
      fileProblem = e instanceof Error ? e.message : "the file could not be changed";
    }
    retireHoneytoken(this.deps.db, id, this.now());
    this.refresh();
    return {
      id,
      file: token.file,
      removedLines: lines.removed,
      keptNames: lines.kept,
      ...(fileProblem === undefined ? {} : { fileProblem }),
    };
  }

  private async plantSalt(): Promise<Uint8Array> {
    if (this.salt !== undefined) return this.salt;
    // One read or creation for every plant that waits: two salts would leave one plant's decoys unfound.
    this.saltReady ??= readHoneytokenSalt(this.deps.vault)
      .then((salt) => salt ?? createHoneytokenSalt(this.deps.vault))
      .finally(() => {
        this.saltReady = undefined;
      });
    this.salt = await this.saltReady;
    return this.salt;
  }

  /** The matcher's set and the state, from what is stored now. */
  private refresh(): void {
    const values = activeValues(this.deps.db);
    if (values.length === 0) {
      this.state = "none_planted";
      setActiveHoneytokens(undefined);
    } else if (this.salt !== undefined) {
      this.state = "on";
      setActiveHoneytokens(this.salt, values);
    }
  }

  private record(sightings: readonly HoneytokenSighting[]): void {
    recordSightings(this.deps.db, sightings);
    for (const s of sightings) this.notify(s);
  }

  private notify(s: HoneytokenSighting): void {
    const last = this.notifiedAt.get(s.honeytokenId);
    if (last !== undefined && s.at - last < HONEYTOKEN_NOTIFY_EVERY_MS) return;
    this.notifiedAt.set(s.honeytokenId, s.at);
    void this.notifications
      ?.show(
        "A planted credential was used",
        `Decoy ${s.honeytokenId} was seen (${s.place}). Run: nimbus honeytoken alerts. If this was not you: nimbus panic`,
      )
      // The alert stands in `nimbus status` whether or not a notification could be shown.
      .catch(() => undefined);
  }
}
