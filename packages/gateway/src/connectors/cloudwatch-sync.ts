// The CloudWatch sync: the alarms every time, and a page of the log groups. Neither holds the other up: what
// one of them brought is stored and remembered, then the run fails with the other's error.

import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import { awsCliFailed, roundFailed, unreadableAnswer } from "../sync/request-failed.ts";
import {
  type Syncable,
  type SyncContext,
  SyncRequestFailedError,
  type SyncResult,
  syncNoopResult,
} from "../sync/types.ts";
import { awsCliJson, awsCredentialsExtra, type RunAwsCli } from "./_lib/aws-cli.ts";
import {
  areLogGroupsDue,
  type LogGroupsPlace,
  logGroupsPlaceOf,
  readLogGroups,
} from "./cloudwatch-log-groups.ts";
import type { MuteState } from "./monitoring/alert-episodes.ts";
import {
  type CloudwatchAlarm,
  firingAlarms,
  parseAlarms,
  parseStateChanges,
  type StateChange,
} from "./monitoring/cloudwatch-alarms.ts";
import { type MuteRules, readMuteRules } from "./monitoring/cloudwatch-mutes.ts";
import {
  cursorOf,
  type FiringMarks,
  marksOf,
  storeFiringAlerts,
} from "./monitoring/firing-sync.ts";
import { decodeNimbusJsonCursorObject } from "./nimbus-json-cursor.ts";
import { numberField } from "./unknown-record.ts";

export type { RunAwsCli };

const SERVICE_ID = "cloudwatch";
const CURSOR_PREFIX = "nimbus-cw1:";
const MIN_MS = 60_000;
const DAY_MS = 24 * 60 * MIN_MS;
const MAX_PAUSE_MS = 7 * DAY_MS;
/** AWS may list a change a moment late, so the next look goes back this far. */
const OVERLAP_MS = 5 * MIN_MS;
const MAX_CHANGES = 1000;
const MAX_LOOKED_UP = 200;
/** Windows limits the length of a command. */
const NAMES_PER_COMMAND = 50;
const ALARM_TYPES = ["MetricAlarm", "CompositeAlarm"];
const LIMITS = ["--cli-connect-timeout", "10", "--cli-read-timeout", "30"];

export type CloudwatchSyncableOptions = {
  ensureCloudwatchMcpRunning: () => Promise<void>;
  /** Override the AWS-CLI runner (dependency injection for tests). */
  runAwsCli?: RunAwsCli;
  readonly nowMs?: () => number;
};

/** What a run leaves for the next one. */
type Progress = {
  readonly marks: FiringMarks;
  /** From when the next run reads the changes; without it, the alarms were never read. */
  readonly historyFromMs?: number | undefined;
  readonly groups?: LogGroupsPlace | undefined;
};

function progressOf(cursor: string | null): Progress {
  const payload = decodeNimbusJsonCursorObject(cursor, CURSOR_PREFIX) ?? {};
  return {
    marks: marksOf(cursor, CURSOR_PREFIX),
    historyFromMs: numberField(payload, "historyFromMs"),
    groups: logGroupsPlaceOf(payload["groups"]),
  };
}

function cursorFor({ marks, historyFromMs, groups }: Progress): string {
  return cursorOf(CURSOR_PREFIX, marks, {
    ...(historyFromMs === undefined ? {} : { historyFromMs }),
    ...(groups === undefined ? {} : { groups }),
  });
}

type History = {
  readonly changes: readonly StateChange[];
  readonly fromMs: number;
  readonly nextFromMs: number;
  readonly cut: boolean;
};

type AlarmsPart = Pick<Progress, "marks" | "historyFromMs"> & {
  readonly bytes: number;
  readonly stored: number;
  readonly truncated?: string;
};

class AlarmReader {
  bytes = 0;
  /** What went wrong in this run. */
  readonly said = new Set<string>();

  constructor(
    private readonly ctx: SyncContext,
    private readonly runAws: RunAwsCli,
    private readonly nowMs: number,
    private readonly saidBefore: ReadonlySet<string>,
  ) {}

  async #run(args: string[]): Promise<Awaited<ReturnType<RunAwsCli>>> {
    const res = await this.runAws(this.ctx, args);
    this.bytes += res.text.length;
    return res;
  }

  /** One line in the log, not one every two minutes. */
  #warn(message: string, why?: unknown): void {
    this.said.add(message);
    if (this.saidBefore.has(message)) return;
    this.ctx.logger.warn({ serviceId: SERVICE_ID, why }, `cloudwatch sync: ${message}`);
  }

  async #inAlarm(): Promise<CloudwatchAlarm[]> {
    const what = "aws cloudwatch describe-alarms";
    const args = ["cloudwatch", "describe-alarms", "--state-value", "ALARM"];
    const res = await this.#run([...args, "--alarm-types", ...ALARM_TYPES]);
    if (!res.ok) throw awsCliFailed(what, res.stderr);
    const alarms = parseAlarms(res.text);
    if (alarms === null) throw unreadableAnswer(what, res.text);
    return alarms;
  }

  /** The changes since the last look. When they cannot be read, the next run asks from the same moment. */
  async #history({ marks, historyFromMs }: Progress): Promise<History> {
    const { nowMs } = this;
    const fromMs =
      marks.alertsRead && historyFromMs !== undefined
        ? Math.max(Math.min(historyFromMs, nowMs), nowMs - MAX_PAUSE_MS)
        : nowMs - DAY_MS;
    const res = await this.#run([
      "cloudwatch",
      "describe-alarm-history",
      "--history-item-type",
      "StateUpdate",
      "--alarm-types",
      ...ALARM_TYPES,
      "--start-date",
      new Date(fromMs).toISOString(),
      "--max-items",
      String(MAX_CHANGES),
    ]);
    const answer = res.ok ? parseStateChanges(res.text) : null;
    if (answer === null) {
      this.#warn("the alarm history was not read", awsCliFailed("history", res.stderr).message);
      // The day before the first look belongs to that look only: later it would seem new.
      const nextFromMs = marks.alertsRead ? (historyFromMs ?? nowMs) : nowMs;
      return { changes: [], fromMs: nowMs, nextFromMs, cut: false };
    }
    const { changes, cut } = answer;
    if (cut) this.#warn("too many alarm changes, the oldest were left out");
    return {
      changes,
      fromMs: cut ? (changes[0]?.atMs ?? nowMs) : fromMs,
      nextFromMs: nowMs - OVERLAP_MS,
      cut,
    };
  }

  /** The alarms with these names, as far as they still exist and can be read. */
  async #named(names: readonly string[]): Promise<CloudwatchAlarm[]> {
    const out: CloudwatchAlarm[] = [];
    if (names.length > MAX_LOOKED_UP) this.#warn("too many alarms to look them all up");
    const asked = names.slice(0, MAX_LOOKED_UP);
    for (let i = 0; i < asked.length; i += NAMES_PER_COMMAND) {
      // Inside JSON: as an argument, a name that begins with `-` or `file://` would mean something else.
      const input = JSON.stringify({
        AlarmNames: asked.slice(i, i + NAMES_PER_COMMAND),
        AlarmTypes: ALARM_TYPES,
      });
      const res = await this.#run(["cloudwatch", "describe-alarms", "--cli-input-json", input]);
      const alarms = res.ok ? parseAlarms(res.text) : null;
      if (alarms === null) {
        this.#warn("alarms were not looked up", awsCliFailed("lookup", res.stderr).message);
      }
      out.push(...(alarms ?? []));
    }
    return out;
  }

  async #muteRules(): Promise<MuteRules> {
    const rules = await readMuteRules((args) => this.#run(args));
    if (!rules.complete) this.#warn("not every mute rule was read");
    return rules;
  }

  async read(last: Progress): Promise<AlarmsPart> {
    const { nowMs } = this;
    const alarms = await this.#inAlarm();
    const history = await this.#history(last);
    const { changes, fromMs } = history;
    const inAlarm = new Map(alarms.map((a) => [a.name, a]));
    const over = new Set(changes.filter((c) => c.atMs <= nowMs).map((c) => c.name));
    const others = await this.#named([...over].filter((name) => !inAlarm.has(name)));
    const byName = new Map(others.map((a) => [a.name, a]));
    const rules =
      alarms.length === 0 ? { names: new Set(), complete: true } : await this.#muteRules();
    const muteOf = (name: string): MuteState => {
      const alarm = inAlarm.get(name) ?? byName.get(name);
      if (alarm === undefined) return "unknown";
      if (alarm.tellsNobody) return "yes";
      // It is over: what held it back while it fired may be gone.
      if (!inAlarm.has(name)) return "unknown";
      if (rules.names.has(name)) return "yes";
      return rules.complete ? "no" : "unknown";
    };
    const firing = firingAlarms({ alarms, others, changes, fromMs, nowMs, muteOf });
    const { marks } = last;
    const result = storeFiringAlerts(this.ctx, SERVICE_ID, { firing, marks, nowMs, fromMs });
    let truncated: string | undefined;
    if (history.cut) truncated = "alarm history cap";
    if (result.left > 0) truncated = "alert cap";
    return {
      bytes: this.bytes,
      stored: result.stored,
      marks: result.marks,
      historyFromMs: history.nextFromMs,
      ...(truncated === undefined ? {} : { truncated }),
    };
  }
}

/** The value, or the request that failed. Any other error is a fault and goes on. */
async function attempt<T>(part: Promise<T>): Promise<T | SyncRequestFailedError> {
  try {
    return await part;
  } catch (err) {
    if (err instanceof SyncRequestFailedError) return err;
    throw err;
  }
}

export function createCloudwatchSyncable(options: CloudwatchSyncableOptions): Syncable {
  const runAws = options.runAwsCli ?? awsCliJson;
  const run: RunAwsCli = (ctx, args) => runAws(ctx, [...args, ...LIMITS]);
  let said: ReadonlySet<string> = new Set();
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 2 * MIN_MS,
    initialSyncDepthDays: 30,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureCloudwatchMcpRunning();
      // CloudWatch reuses the AWS credentials.
      if ((await awsCredentialsExtra(ctx)) === null) return syncNoopResult(cursor, t0);
      // The command line does not pass AWS's clock on.
      const nowMs = options.nowMs?.() ?? Date.now();
      const last = progressOf(cursor);
      const reader = new AlarmReader(ctx, run, nowMs, said);
      const alarms = await attempt(reader.read(last));
      said = reader.said;
      const groups = areLogGroupsDue(last.groups, nowMs)
        ? await attempt(readLogGroups(run, ctx, last.groups, nowMs))
        : { place: last.groups, stored: 0, bytes: 0 };

      const failedAlarms = alarms instanceof SyncRequestFailedError;
      const failedGroups = groups instanceof SyncRequestFailedError;
      const next = cursorFor({
        ...(failedAlarms ? last : alarms),
        groups: failedGroups ? undefined : groups.place,
      });
      if (failedAlarms) throw roundFailed(alarms.message, next);
      if (failedGroups) throw roundFailed(groups.message, next);
      return {
        ...syncPassCursorSuccess(
          t0,
          alarms.bytes + groups.bytes,
          next,
          alarms.stored + groups.stored,
        ),
        ...(alarms.truncated === undefined ? {} : { truncated: alarms.truncated }),
      };
    },
  };
}
