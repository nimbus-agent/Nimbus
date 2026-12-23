/**
 * Tells the owner once when permissions of a policy first count as unused (I71). It reads the stored
 * rows alone, and what it says is a number and a command: a notification shows on a locked screen.
 */
import type { AccessStore } from "./store.ts";
import type { AccessState } from "./types.ts";
import { type AccessRules, DAY_MS, reviewAccess } from "./unused.ts";

export interface AccessWatchDeps {
  readonly state: () => AccessState | undefined;
  /** Undefined when the section cannot be read: an `ignore` line may be what is wrong with it. */
  readonly rules: () => AccessRules | undefined;
  /** True when the notification was shown. Anything else leaves its policies for a later run. */
  readonly notify: (title: string, body: string) => Promise<boolean>;
}

export function accessNoticeBody(policies: number): string {
  const what = policies === 1 ? "1 AWS policy has" : `${String(policies)} AWS policies have`;
  return `${what} permissions nobody used. Run "nimbus access unused" to see them.`;
}

export type AccessWatch = (store: Pick<AccessStore, "noticed">, now: number) => Promise<void>;

/** At most one notification a day; what it held back is in the next one. */
export function createAccessWatch({ state, rules, notify }: AccessWatchDeps): AccessWatch {
  return async (store, now) => {
    const read = state();
    const current = rules();
    if (read === undefined || current === undefined) return;
    const { account, noticeAt } = read.run;
    if (noticeAt !== null && now - noticeAt < DAY_MS) return;
    const fresh = reviewAccess(read, current, now)
      .policies.filter((r) => r.findings.length > 0 && r.policy.noticedAt === null)
      .map((r) => r.policy.key);
    if (fresh.length === 0) return;
    if (await notify("Nimbus", accessNoticeBody(fresh.length))) store.noticed(account, fresh, now);
  };
}
