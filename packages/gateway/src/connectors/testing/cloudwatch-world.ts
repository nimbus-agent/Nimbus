// An AWS account that answers the `aws` commands of the CloudWatch sync in the process, as its service
// description says, and a sync that asks it. Test support only.

import type { Database } from "bun:sqlite";
import type { SyncContext, SyncResult } from "../../sync/types.ts";
import { createCloudwatchSyncable } from "../cloudwatch-sync.ts";
import { createMemoryIndexDb, syncTestContext } from "../connector-sync-test-helpers.ts";
import { decodeNimbusJsonCursorObject } from "../nimbus-json-cursor.ts";
import { awsVault, logGroupsPage } from "./cloudwatch-sync.test-helpers.ts";
import { type StoredItem, storedAlerts, t } from "./prometheus-world.ts";

export const CURSOR_PREFIX = "nimbus-cw1:";
export const HOUR = 60;
export const DAY = 24 * HOUR;
/** The command failed and said nothing. */
export const FAILED = { ok: false, text: "", stderr: "" };
export const DENIED = {
  ok: false,
  text: "",
  stderr:
    "An error occurred (AccessDenied) when calling the X operation: User: arn:aws:iam::123456789012:user/me",
};

export type AlarmFixture = {
  readonly name: string;
  readonly description?: string;
  readonly actions?: boolean;
  readonly suppressed?: boolean;
  readonly composite?: boolean;
  /** Its changes: the minute, and whether it goes into ALARM then. */
  readonly changes: readonly (readonly [number, boolean])[];
};

type Answer = { readonly ok: boolean; readonly text: string; readonly stderr?: string };
const iso = (ms: number): string => new Date(ms).toISOString();

export class CloudwatchWorld {
  nowMs = t(0);
  alarms: AlarmFixture[] = [];
  /** Active mute rules: name to the alarms it names. */
  rules: Record<string, readonly string[]> = {};
  groups: string[] = [];
  groupsPerPage = 50;
  /** Answers instead of AWS when it returns something. */
  override: (command: string, args: readonly string[]) => Answer | undefined = () => undefined;
  readonly asked: string[][] = [];
  readonly db: Database = createMemoryIndexDb();
  cursor: string | null = null;
  readonly warned: unknown[] = [];
  readonly #ctx: SyncContext;

  readonly #syncable = createCloudwatchSyncable({
    ensureCloudwatchMcpRunning: async () => {},
    nowMs: () => this.nowMs,
    runAwsCli: async (_ctx, args) => this.#answer(args),
  });

  constructor() {
    this.#ctx = syncTestContext(this.db, awsVault(), "cloudwatch");
    this.#ctx.logger.warn = ((...args: unknown[]) => {
      this.warned.push(args);
    }) as SyncContext["logger"]["warn"];
  }

  async run(nowMin: number): Promise<SyncResult> {
    this.nowMs = t(nowMin);
    const result = await this.#syncable.sync(this.#ctx, this.cursor);
    this.cursor = result.cursor;
    return result;
  }

  alerts(): StoredItem[] {
    return storedAlerts(this.db, "cloudwatch");
  }

  logGroups(): number {
    return this.db.query("SELECT 1 FROM item WHERE type = 'log_group'").all().length;
  }

  /** The commands asked since the last call, by name. */
  commands(): string[] {
    return this.asked.splice(0).map((args) => args[1] ?? "");
  }

  #answer(args: string[]): Answer {
    this.asked.push(args);
    const command = args[1] ?? "";
    const other = this.override(command, args);
    if (other !== undefined) return other;
    const answer = this.#bodies[command]?.(args);
    return { ok: answer !== undefined, text: answer === undefined ? "" : JSON.stringify(answer) };
  }

  readonly #bodies: Readonly<Record<string, (args: readonly string[]) => unknown>> = {
    "describe-alarms": (args) => {
      const json = jsonOf(args);
      const names = json === null ? null : new Set(json["AlarmNames"] as string[]);
      const listed = this.alarms.filter((a) =>
        names === null ? this.#isInAlarm(a) : names.has(a.name),
      );
      const raw = (isComposite: boolean) =>
        listed.filter((a) => (a.composite === true) === isComposite).map((a) => this.#raw(a));
      return { MetricAlarms: raw(false), CompositeAlarms: raw(true) };
    },
    "describe-alarm-history": (args) => {
      const from = Date.parse(args[args.indexOf("--start-date") + 1] ?? "");
      const items = this.alarms
        .flatMap((a) => a.changes.map(([minute, firing]) => ({ a, ms: t(minute), firing })))
        .filter((c) => c.ms >= from && c.ms <= this.nowMs)
        .sort((x, y) => y.ms - x.ms)
        .map(({ a, ms, firing }) => ({
          AlarmName: a.name,
          Timestamp: iso(ms),
          HistoryItemType: "StateUpdate",
          HistorySummary: firing
            ? "Alarm updated from OK to ALARM"
            : "Alarm updated from ALARM to OK",
        }));
      return { AlarmHistoryItems: items };
    },
    "list-alarm-mute-rules": () => ({
      AlarmMuteRuleSummaries: Object.keys(this.rules).map((name) => ({
        AlarmMuteRuleArn: `arn:aws:cloudwatch:us-east-1:123456789012:alarm-mute-rule:${name}`,
      })),
    }),
    "get-alarm-mute-rule": (args) => ({
      MuteTargets: { AlarmNames: this.rules[String(jsonOf(args)?.["AlarmMuteRuleName"])] },
    }),
    "describe-log-groups": (args) => {
      const at = args.indexOf("--next-token");
      const from = at < 0 ? 0 : Number(args[at + 1]);
      const to = from + this.groupsPerPage;
      const next = to < this.groups.length ? String(to) : undefined;
      return JSON.parse(logGroupsPage(this.groups.slice(from, to), next)) as unknown;
    },
    "describe-log-streams": () => ({ logStreams: [] }),
  };

  #past(a: AlarmFixture) {
    return a.changes.filter(([minute]) => t(minute) <= this.nowMs);
  }

  #isInAlarm(a: AlarmFixture): boolean {
    return this.#past(a).at(-1)?.[1] === true;
  }

  #raw(a: AlarmFixture): unknown {
    return {
      AlarmName: a.name,
      AlarmDescription: a.description,
      ActionsEnabled: a.actions ?? true,
      StateValue: this.#isInAlarm(a) ? "ALARM" : "OK",
      StateTransitionedTimestamp: iso(t(this.#past(a).at(-1)?.[0] ?? 0)),
      ...(a.suppressed === true ? { ActionsSuppressedBy: "Alarm" } : {}),
    };
  }
}

function jsonOf(args: readonly string[]): Record<string, unknown> | null {
  const at = args.indexOf("--cli-input-json");
  return at < 0 ? null : (JSON.parse(args[at + 1] ?? "") as Record<string, unknown>);
}

export const alarm = (
  changes: AlarmFixture["changes"],
  over: Partial<AlarmFixture> = {},
): AlarmFixture => ({ name: "checkout-5xx", changes, ...over });
/** One that has read CloudWatch before, two minutes ago. */
export async function looking(): Promise<CloudwatchWorld> {
  const w = new CloudwatchWorld();
  await w.run(-2);
  w.commands();
  return w;
}
export const cursorOf = (text: string | null) =>
  decodeNimbusJsonCursorObject(text, CURSOR_PREFIX) ?? {};
export const seen = (w: CloudwatchWorld) =>
  w
    .alerts()
    .map((a) => [
      a.meta["alert_name"],
      a.meta["status"],
      (Number(a.meta["opened_at_ms"]) - t(0)) / 60_000,
      a.meta["baseline"],
    ]);
