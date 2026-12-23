/** The Okta access review over a real index, with only Okta faked: an org whose people, log and faults a test sets. */
import type { Database } from "bun:sqlite";
import type { AccessReviewConfig } from "../../config/access-review-toml.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "../../connectors/connector-sync-test-helpers.ts";
import { ProviderRateLimiter } from "../../sync/rate-limiter.ts";
import { readOktaAccess } from "../read.ts";
import { eraseOktaAccessForService, oktaAccessStore } from "../store.ts";
import { createOktaAccessSyncable, type OktaAccessSyncable } from "../sync.ts";
import { DAY_MS, OKTA_ACCESS_SERVICE_ID, type OktaAccessState } from "../types.ts";
import { type OktaAccessReview, reviewOktaAccess } from "../unused.ts";
import type { OktaAccessWatch } from "../watch.ts";

export const ORG = "https://acme.okta.com";
/** Noon, so that "a day" and "a UTC day" differ. */
export const START = Date.parse("2026-01-01T12:00:00Z");

export interface FakePerson {
  readonly id: string;
  readonly name?: string;
  readonly scope?: string;
  readonly status?: string;
  readonly created?: string;
}
export interface FakeApp {
  readonly id: string;
  readonly label?: string;
  readonly signOnMode: string;
  readonly people: readonly FakePerson[];
}

export const saml = (id: string, people: readonly FakePerson[], label = id): FakeApp => ({
  id,
  label,
  signOnMode: "SAML_2_0",
  people,
});

export const signIn = (appId: string, userId: string, at: number): object => ({
  uuid: `${appId}-${userId}-${String(at)}`,
  published: new Date(at).toISOString(),
  eventType: "user.authentication.sso",
  actor: { id: userId, type: "User", alternateId: "secret-login" },
  client: { ipAddress: "203.0.113.9" },
  target: [
    { id: "0ua1", type: "AppUser" },
    { id: appId, type: "AppInstance" },
  ],
});

type Fault = (url: URL) => Response | undefined;

export interface OktaHarness {
  readonly db: Database;
  readonly config: AccessReviewConfig;
  now: number;
  apps: readonly FakeApp[];
  /** What Okta's log holds, in the order it stored it. */
  readonly log: object[];
  readonly asked: { readonly url: URL; readonly init: RequestInit }[];
  /** Answers in Okta's place when it returns something. */
  fault: Fault;
  origin: string;
  readonly syncable: OktaAccessSyncable;
  /** One run, and whether it asks to go on. */
  readonly sync: () => Promise<boolean>;
  /** Runs every six hours for this many days; `each` is called before a run. */
  readonly syncFor: (days: number, each?: (day: number) => void) => Promise<void>;
  readonly state: () => OktaAccessState | undefined;
  readonly review: (more?: Partial<AccessReviewConfig>) => OktaAccessReview;
  /** The verdict on one assignment, or the state of an application that is not judged. */
  readonly verdict: (appId: string, userId: string) => string;
}

const PAGE = 2;

class NoWait extends ProviderRateLimiter {
  override async acquire(): Promise<void> {}
}

export function oktaHarness(
  apps: readonly FakeApp[],
  options: { readonly watch?: OktaAccessWatch; readonly rules?: Partial<AccessReviewConfig> } = {},
): OktaHarness {
  const db = createMemoryIndexDb();
  const h = { now: START, apps, fault: (() => undefined) as Fault, origin: ORG };
  const log: object[] = [];
  const asked: { url: URL; init: RequestInit }[] = [];
  const config: AccessReviewConfig = {
    aws: false,
    unusedDays: 30,
    ignore: [],
    okta: true,
    oktaIgnore: [],
    terraform: [],
    ...options.rules,
  };

  /** Lists end without a next link; the log always has one. */
  const page = (url: URL, rows: readonly unknown[], polling: boolean): Response => {
    const from = Number(url.searchParams.get("after") ?? "0");
    const shown = rows.slice(from, from + PAGE);
    const next = new URL(url);
    next.searchParams.set("after", String(from + shown.length));
    const more = polling || from + PAGE < rows.length;
    const link = `<${url.href}>; rel="self"${more ? `, <${next.href}>; rel="next"` : ""}`;
    return Response.json(shown, { headers: { link } });
  };
  const okta = (url: URL): Response => {
    if (url.pathname === "/api/v1/apps") {
      return page(
        url,
        h.apps.map(({ people: _people, ...app }) => app),
        false,
      );
    }
    if (url.pathname === "/api/v1/logs") {
      const since = Date.parse(url.searchParams.get("since") ?? "");
      const at = (e: object) => Date.parse((e as { published?: string }).published ?? "");
      return page(
        url,
        log.filter((e) => !(at(e) < since)),
        true,
      );
    }
    const id = /^\/api\/v1\/apps\/(\w+)\/users$/.exec(url.pathname)?.[1];
    const app = h.apps.find((a) => a.id === id);
    if (app === undefined) return new Response("no such page", { status: 404 });
    const people = app.people.map(({ id: userId, name, ...p }) => ({
      scope: "USER",
      status: "ACTIVE",
      created: "2020-01-01T00:00:00.000Z",
      ...p,
      id: userId,
      credentials: name === undefined ? null : { userName: name },
    }));
    return page(url, people, false);
  };

  const syncable = createOktaAccessSyncable({
    config: () => ({ kind: "ok", config }),
    openStore: (signal) => oktaAccessStore(db, signal),
    erase: () => eraseOktaAccessForService(db, OKTA_ACCESS_SERVICE_ID),
    ...(options.watch === undefined ? {} : { watch: options.watch }),
    now: () => h.now,
    fetch: async (address, init) => {
      const url = new URL(address);
      asked.push({ url, init });
      return h.fault(url) ?? okta(url);
    },
  });
  const sync = async (): Promise<boolean> => {
    const vault = createStubVault({ "okta.org_url": h.origin, "okta.token": "tok-1" });
    const ctx = syncTestContext(db, vault, OKTA_ACCESS_SERVICE_ID);
    const out = await syncable.sync({ ...ctx, rateLimiter: new NoWait() }, null);
    return out.hasMore;
  };
  const state = () => readOktaAccess(db);
  const review = (more: Partial<AccessReviewConfig> = {}): OktaAccessReview => {
    const stored = state();
    if (stored === undefined) throw new Error("nothing was stored");
    return reviewOktaAccess(stored, { ...config, ...more }, h.now);
  };
  return Object.assign(h, {
    db,
    config,
    log,
    asked,
    syncable,
    sync,
    state,
    review,
    syncFor: async (days: number, each: (day: number) => void = () => {}) => {
      for (let run = 0; run <= days * 4; run += 1) {
        if (run > 0) h.now += DAY_MS / 4;
        each(run / 4);
        await sync();
      }
    },
    verdict: (appId: string, userId: string): string => {
      const { data, apps: reviews } = review();
      if (data !== "fresh") return data;
      const app = reviews.find((a) => a.app.appId === appId);
      if (app === undefined) return "no application";
      if (app.state !== "judged") return app.state;
      const one = app.assignments.find((a) => a.assignment.userId === userId);
      return one?.verdict.state ?? "no assignment";
    },
  });
}
