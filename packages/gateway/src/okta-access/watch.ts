/**
 * Tells the owner once when people first count as not using an application (I74). It reads the stored rows alone, and
 * what it says is a number and a command: a notification shows on a locked screen.
 */
import type { OktaAccessStore } from "./store.ts";
import { DAY_MS, type OktaAccessState } from "./types.ts";
import { type OktaAccessRules, reviewOktaAccess, unusedOf } from "./unused.ts";

export interface OktaAccessWatchDeps {
  readonly state: () => OktaAccessState | undefined;
  /** Undefined when the section cannot be read. */
  readonly rules: () => OktaAccessRules | undefined;
  /** True when the notification was shown. Anything else leaves its applications for a later run. */
  readonly notify: (title: string, body: string) => Promise<boolean>;
}

export function oktaAccessNoticeBody(apps: number): string {
  const what =
    apps === 1
      ? "1 Okta application has people who do not use it."
      : `${String(apps)} Okta applications have people who do not use them.`;
  return `${what} Run "nimbus access unused" to see them.`;
}

export type OktaAccessWatch = (
  store: Pick<OktaAccessStore, "noticed">,
  now: number,
) => Promise<void>;

/** At most one notification a day; what it held back is in the next one. */
export function createOktaAccessWatch(deps: OktaAccessWatchDeps): OktaAccessWatch {
  return async (store, now) => {
    const state = deps.state();
    const rules = deps.rules();
    if (state === undefined || rules === undefined) return;
    const { noticeAt } = state.run;
    if (noticeAt !== null && now - noticeAt < DAY_MS) return;
    const fresh = reviewOktaAccess(state, rules, now)
      .apps.filter((r) => r.app.noticedAt === null && unusedOf(r).length > 0)
      .map((r) => r.app.appId);
    if (fresh.length === 0) return;
    if (await deps.notify("Nimbus", oktaAccessNoticeBody(fresh.length))) store.noticed(fresh, now);
  };
}
