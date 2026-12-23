/** The access review over a real index, with only the `aws` command faked: its answers have the shape AWS CLI 2.34 prints. */
import type { Database } from "bun:sqlite";
import type { AccessReviewConfig } from "../../config/access-review-toml.ts";
import {
  createMemoryIndexDb,
  createStubVault,
  syncTestContext,
} from "../../connectors/connector-sync-test-helpers.ts";
import type { AwsAnswer } from "../aws-iam.ts";
import { readAccessState } from "../read.ts";
import { accessStore } from "../store.ts";
import { type AccessSyncable, createAccessSyncable } from "../sync.ts";
import { type AccessReview, DAY_MS, type PolicyReview, reviewAccess } from "../unused.ts";

export const ACCOUNT = "123456789012";
export const arn = (rest: string, account = ACCOUNT): string => `arn:aws:iam::${account}:${rest}`;
export const START = Date.parse("2026-01-01T00:00:00Z");
export const iso = (at: number): string => new Date(at).toISOString();

export const allow = (action: unknown, more: object = {}) => ({
  Version: "2012-10-17",
  Statement: [{ Effect: "Allow", Action: action, Resource: "*", ...more }],
});

export interface Granted {
  readonly name: string;
  readonly id?: string;
  readonly path?: string;
  readonly inline?: Readonly<Record<string, unknown>>;
  readonly attached?: readonly string[];
  readonly boundary?: string;
}
export interface Managed {
  readonly name: string;
  readonly id?: string;
  readonly document: unknown;
  /** AWS's own count, when it must differ from the holders listed. */
  readonly attachments?: number;
}
export interface Account {
  readonly id?: string;
  readonly users?: readonly Granted[];
  readonly roles?: readonly Granted[];
  readonly groups?: readonly Granted[];
  readonly policies?: readonly Managed[];
  /** Regions switched on beside us-east-1. */
  readonly regions?: readonly string[];
}
/** `service` or `service:Action` to when it was last used, or null for never. */
export type Use = Readonly<Record<string, number | null>>;

function details(kind: "User" | "Role" | "Group", of: readonly Granted[] = [], id: string) {
  return of.map((g) => ({
    Path: "/",
    [`${kind}Name`]: g.name,
    [`${kind}Id`]: g.id ?? `ID-${g.name}`,
    Arn: arn(`${kind.toLowerCase()}/${g.path ?? ""}${g.name}`, id),
    [`${kind}PolicyList`]: Object.entries(g.inline ?? {}).map(([PolicyName, PolicyDocument]) => ({
      PolicyName,
      PolicyDocument,
    })),
    AttachedManagedPolicies: (g.attached ?? []).map((p) => ({
      PolicyName: p,
      PolicyArn: p.startsWith("arn:") ? p : arn(`policy/${p}`, id),
    })),
    ...(g.boundary === undefined
      ? {}
      : {
          PermissionsBoundary: {
            PermissionsBoundaryType: "Policy",
            PermissionsBoundaryArn: arn(`policy/${g.boundary}`, id),
          },
        }),
  }));
}

/** The body of a whole inventory. */
export function inventoryBody({ id = ACCOUNT, users, roles, groups, policies = [] }: Account) {
  const all = [...(users ?? []), ...(roles ?? []), ...(groups ?? [])];
  return {
    UserDetailList: details("User", users, id),
    RoleDetailList: details("Role", roles, id),
    GroupDetailList: details("Group", groups, id),
    Policies: policies.map((p) => ({
      PolicyName: p.name,
      PolicyId: p.id ?? `ID-${p.name}`,
      Arn: arn(`policy/${p.name}`, id),
      DefaultVersionId: "v2",
      AttachmentCount:
        p.attachments ?? all.filter((g) => (g.attached ?? []).includes(p.name)).length,
      PolicyVersionList: [
        { VersionId: "v1", IsDefaultVersion: false, Document: allow("old:Thing") },
        { VersionId: "v2", IsDefaultVersion: true, Document: p.document },
      ],
    })),
    IsTruncated: false,
  };
}

/** The body of the Region list: us-east-1, one that is off, and `on`. */
export const regionsBody = (on: readonly string[] = []) => ({
  Regions: [
    { RegionName: "us-east-1", RegionOptStatus: "ENABLED_BY_DEFAULT" },
    { RegionName: "mx-central-1", RegionOptStatus: "DISABLED" },
    ...on.map((RegionName) => ({ RegionName, RegionOptStatus: "ENABLED" })),
  ],
});

/** The body of a finished report. */
export function reportBody(use: Use) {
  const services = [...new Set(Object.keys(use).map((k) => k.split(":")[0] ?? ""))];
  return {
    JobStatus: "COMPLETED",
    JobType: "ACTION_LEVEL",
    ServicesLastAccessed: services.map((service) => ({
      ServiceName: service.toUpperCase(),
      ServiceNamespace: service,
      ...date("LastAuthenticated", use[service]),
      TrackedActionsLastAccessed: Object.entries(use)
        .filter(([k]) => k.startsWith(`${service}:`))
        .map(([k, at]) => ({
          ActionName: k.slice(service.length + 1),
          ...date("LastAccessedTime", at),
        })),
    })),
    IsTruncated: false,
  };
}
const date = (key: string, at: number | null | undefined) =>
  at === null || at === undefined ? {} : { [key]: iso(at) };

export const answer = (body: unknown): AwsAnswer => ({ ok: true, text: JSON.stringify(body) });
export const refused = (code: string): AwsAnswer => ({
  ok: false,
  text: "",
  stderr: `aws: [ERROR]: An error occurred (${code}) when calling it: User: ${arn("user/secret-name")}`,
});

const flag = (args: readonly string[], name: string): string | undefined =>
  args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

export interface Harness {
  readonly db: Database;
  readonly syncable: AccessSyncable;
  readonly calls: string[][];
  /** The credential each run handed to its commands. */
  readonly credentials: Readonly<Record<string, string>>[];
  now: number;
  account: Account;
  /** By report subject; one that is not here gets an empty report. */
  use: Record<string, Use>;
  config: AccessReviewConfig;
  /** Answers instead of the fake's own; `undefined` leaves it to the fake. */
  answers: (args: readonly string[]) => AwsAnswer | undefined;
  onCall: (args: readonly string[]) => void;
  sync(): Promise<void>;
  /** Syncs now and again every day until `days` later. */
  syncFor(days: number): Promise<void>;
  review(): AccessReview;
  policy(key: string): PolicyReview | undefined;
}

export function harness(account: Account, use: Record<string, Use> = {}): Harness {
  const db = createMemoryIndexDb();
  const vault = createStubVault({
    "aws.access_key_id": "AKIAEXAMPLE",
    "aws.secret_access_key": "test",
    "aws.default_region": "eu-west-1",
  });
  const jobs: string[] = [];
  const own = (args: readonly string[]): AwsAnswer => {
    switch (args[1]) {
      case "get-caller-identity":
        return answer({ Account: h.account.id ?? ACCOUNT, Arn: arn("user/me"), UserId: "x" });
      case "list-regions":
        return answer(regionsBody(h.account.regions));
      case "get-account-authorization-details":
        return answer(inventoryBody(h.account));
      case "generate-service-last-accessed-details":
        jobs.push(flag(args, "arn") ?? "");
        return answer({ JobId: `job-0000-${String(jobs.length)}` });
      default: {
        const job = Number((flag(args, "job-id") ?? "").split("-").at(-1));
        return answer(reportBody(h.use[jobs[job - 1] ?? ""] ?? {}));
      }
    }
  };
  const syncable = createAccessSyncable({
    config: () => ({ kind: "ok", config: h.config }),
    openStore: (signal) => accessStore(db, signal),
    awsCall: (_ctx, _signal, credentials) => {
      h.credentials.push(credentials);
      return async (args) => {
        h.calls.push(args);
        h.onCall(args);
        return h.answers(args) ?? own(args);
      };
    },
    now: () => h.now,
    wait: async (ms) => {
      h.now += ms;
    },
  });
  const h: Harness = {
    db,
    syncable,
    calls: [],
    credentials: [],
    now: START,
    account,
    use,
    config: { aws: true, unusedDays: 30, ignore: [], okta: false, oktaIgnore: [], terraform: [] },
    answers: () => undefined,
    onCall: () => {},
    async sync() {
      await syncable.sync(syncTestContext(db, vault, "aws_access"), null);
    },
    async syncFor(days) {
      const until = h.now + days * DAY_MS;
      await h.sync();
      while (h.now + DAY_MS <= until) {
        h.now += DAY_MS;
        await h.sync();
      }
    },
    review() {
      const state = readAccessState(db);
      if (state === undefined) throw new Error("nothing was synced");
      return reviewAccess(state, h.config, h.now);
    },
    policy: (key) => h.review().policies.find((p) => p.policy.key === key),
  };
  return h;
}
