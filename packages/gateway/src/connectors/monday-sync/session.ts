/** One run's calls: each is paid for from the day's budget before it is made. */

import { RateLimitError, type SyncContext } from "../../sync/types.ts";
import { utcDay } from "../../util/utc-text.ts";
import { asRecord, extractRecords, numberField } from "../unknown-record.ts";
import { type MondayFetch, MondayRefused, mondayQuery, nextUtcMidnight } from "./api.ts";
import { type DayPlan, dayPlan } from "./budget.ts";
import { USAGE_QUERY } from "./queries.ts";

const SERVICE_ID = "monday";
/** One run's share at most, so a long first sync leaves other connectors their turn. */
export const CALLS_PER_RUN = 40;
const USAGE_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/** The run's calls, or the day's, are used up: the pass keeps its place. */
export class CallsSpent extends Error {}

/** The connector was removed while a request was out: its answer is not written. */
export class MondayRemoved extends Error {}

export class MondaySession {
  calls = 0;
  bytes = 0;

  constructor(
    private readonly ctx: SyncContext,
    private readonly token: string,
    private readonly dailyCalls: number | undefined,
    private readonly fetchImpl: MondayFetch | undefined,
    readonly now: () => number,
    private readonly removed: () => boolean = () => false,
  ) {}

  plan(): DayPlan {
    return dayPlan(this.ctx.callBudget().read(utcDay(this.now())), this.dailyCalls);
  }

  private async send(
    query: string,
    variables: Readonly<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    await this.ctx.rateLimiter.acquire(SERVICE_ID);
    this.ctx.callBudget().count(utcDay(this.now()));
    this.calls += 1;
    const reply = await mondayQuery(this.token, query, variables, {
      fetch: this.fetchImpl,
      now: this.now(),
    });
    if (this.removed()) throw new MondayRemoved();
    this.bytes += reply.bytes;
    return reply.data;
  }

  async call(
    query: string,
    variables: Readonly<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> {
    if (this.calls >= CALLS_PER_RUN || this.plan().remaining <= 0) throw new CallsSpent();
    return await this.send(query, variables);
  }

  /** Asks monday for the account's limit. A refusal is an answer: the limit stays unknown. */
  private async readUsage(): Promise<void> {
    let limit: Record<string, unknown> | undefined;
    try {
      const data = await this.send(USAGE_QUERY, {});
      const platform = asRecord(data["platform_api"]);
      limit = asRecord(platform?.["daily_limit"]) ?? extractRecords(platform, "daily_limit")[0];
    } catch (err) {
      if (!(err instanceof MondayRefused)) throw err;
    }
    const total = limit === undefined ? undefined : numberField(limit, "total");
    const consumption = limit === undefined ? undefined : numberField(limit, "consumption");
    this.ctx.callBudget().recordUsage(utcDay(this.now()), {
      total: total ?? null,
      consumption: consumption ?? null,
      readAt: this.now(),
    });
  }

  /**
   * Reads the account's limit at the first run of a day, then at most every six hours. A run past
   * the budget makes that one call whatever its age, and ends as rate limited until midnight.
   */
  async open(): Promise<void> {
    const state = this.ctx.callBudget().read(utcDay(this.now()));
    const spent = this.plan().remaining <= 0;
    if (spent || state.readAt === null || this.now() - state.readAt >= USAGE_MAX_AGE_MS) {
      await this.readUsage();
    }
    if (this.plan().remaining <= 0) {
      const plan = this.plan();
      throw new RateLimitError(
        new Date(nextUtcMidnight(this.now())),
        plan.accountFull
          ? "monday.com: your whole account has used nearly all of today's API calls; the limit resets at midnight UTC"
          : `monday.com: today's call budget is used up (${String(plan.used)} of ${String(plan.allowance)}); it resets at midnight UTC`,
      );
    }
  }
}
