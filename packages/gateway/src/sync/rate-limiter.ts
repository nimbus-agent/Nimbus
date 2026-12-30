import { setTimeout as delay } from "node:timers/promises";
import { orAborted } from "../util/or-aborted.ts";
import type { ProgressHooks } from "./run-progress.ts";

/** A shorter wait is the ordinary pace of requests, not worth telling. */
const ANNOUNCED_WAIT_MS = 1_000;

export type Provider =
  | "google"
  | "microsoft"
  | "slack"
  | "github"
  | "gitlab"
  | "bitbucket"
  | "linear"
  | "jira"
  | "monday"
  | "azure_devops"
  | "notion"
  | "confluence"
  | "discord"
  | "jenkins"
  | "circleci"
  | "pagerduty"
  | "filesystem"
  | "blame"
  | "trivy"
  | "kubernetes"
  | "aws"
  | "azure"
  | "gcp"
  | "iac"
  | "grafana"
  | "sentry"
  | "newrelic"
  | "datadog"
  | "snyk"
  | "bitrise"
  | "codemagic"
  | "testflight"
  | "firebase"
  | "sonarqube"
  | "semgrep"
  | "wiz"
  | "gitguardian"
  | "okta"
  | "firehydrant"
  | "launchdarkly"
  | "flagsmith"
  | "unleash"
  | "split"
  | "argocd"
  | "flux"
  | "dbt"
  | "metabase"
  | "superset"
  | "databricks"
  | "mlflow"
  | "vercel"
  | "netlify"
  | "stripe"
  | "mercury"
  | "raindrop"
  | "intercom"
  | "zendesk"
  | "lever"
  | "greenhouse"
  | "pipedrive"
  | "stackoverflow"
  | "zotero"
  | "mendeley"
  | "dependencytrack"
  | "elasticsearch"
  | "airflow"
  | "prefect"
  | "dagster"
  | "ramp"
  | "vantage"
  | "openai_billing"
  | "anthropic_billing"
  | "backstage"
  | "statsig"
  | "prometheus"
  | "gcp_billing"
  | "bigquery_jobs"
  | "snowflake_usage"
  | "databricks_usage"
  | "cloudhealth"
  | "flexera"
  | "cloud_carbon_footprint"
  | "climatiq"
  | "opencost"
  | "kubecost"
  | "zoom"
  | "hubspot"
  | "miro"
  | "canva"
  | "figma"
  | "salesforce"
  | "bigquery"
  | "athena"
  | "cloudwatch"
  | "sagemaker"
  | "cloud_logging"
  | "vertex_ai"
  | "imap"
  | "fastmail"
  | "protonmail"
  | "great_expectations"
  | "snowflake"
  | "tableau"
  | "looker"
  | "powerbi"
  | "montecarlo"
  | "bigeye"
  | "workday"
  | "apple";

export interface ProviderQuota {
  requestsPerMinute: number;
  burstSize: number;
}

export const DEFAULT_QUOTAS: Record<Provider, ProviderQuota> = {
  google: { requestsPerMinute: 600, burstSize: 20 },
  microsoft: { requestsPerMinute: 600, burstSize: 20 },
  slack: { requestsPerMinute: 20, burstSize: 5 },
  github: { requestsPerMinute: 83, burstSize: 10 },
  gitlab: { requestsPerMinute: 120, burstSize: 10 },
  bitbucket: { requestsPerMinute: 60, burstSize: 5 },
  linear: { requestsPerMinute: 60, burstSize: 10 },
  // The day's call budget is what really bounds monday.com; this only keeps a pass unhurried.
  monday: { requestsPerMinute: 60, burstSize: 10 },
  // Azure DevOps counts load per person, not requests, and says itself when to wait.
  azure_devops: { requestsPerMinute: 120, burstSize: 20 },
  jira: { requestsPerMinute: 60, burstSize: 10 },
  notion: { requestsPerMinute: 120, burstSize: 5 },
  confluence: { requestsPerMinute: 60, burstSize: 10 },
  discord: { requestsPerMinute: 50, burstSize: 10 },
  jenkins: { requestsPerMinute: 60, burstSize: 10 },
  circleci: { requestsPerMinute: 60, burstSize: 10 },
  pagerduty: { requestsPerMinute: 60, burstSize: 10 },
  filesystem: { requestsPerMinute: 120, burstSize: 20 },
  blame: { requestsPerMinute: 120, burstSize: 20 },
  trivy: { requestsPerMinute: 120, burstSize: 20 },
  kubernetes: { requestsPerMinute: 60, burstSize: 10 },
  aws: { requestsPerMinute: 40, burstSize: 8 },
  azure: { requestsPerMinute: 40, burstSize: 8 },
  gcp: { requestsPerMinute: 40, burstSize: 8 },
  iac: { requestsPerMinute: 20, burstSize: 3 },
  grafana: { requestsPerMinute: 60, burstSize: 10 },
  sentry: { requestsPerMinute: 60, burstSize: 10 },
  newrelic: { requestsPerMinute: 60, burstSize: 10 },
  datadog: { requestsPerMinute: 60, burstSize: 10 },
  snyk: { requestsPerMinute: 60, burstSize: 10 },
  bitrise: { requestsPerMinute: 60, burstSize: 10 },
  codemagic: { requestsPerMinute: 60, burstSize: 10 },
  testflight: { requestsPerMinute: 50, burstSize: 10 },
  firebase: { requestsPerMinute: 40, burstSize: 8 },
  sonarqube: { requestsPerMinute: 60, burstSize: 10 },
  semgrep: { requestsPerMinute: 60, burstSize: 10 },
  wiz: { requestsPerMinute: 60, burstSize: 10 },
  gitguardian: { requestsPerMinute: 60, burstSize: 10 },
  okta: { requestsPerMinute: 30, burstSize: 10 },
  firehydrant: { requestsPerMinute: 60, burstSize: 10 },
  launchdarkly: { requestsPerMinute: 60, burstSize: 10 },
  flagsmith: { requestsPerMinute: 60, burstSize: 10 },
  unleash: { requestsPerMinute: 60, burstSize: 10 },
  split: { requestsPerMinute: 60, burstSize: 10 },
  argocd: { requestsPerMinute: 60, burstSize: 10 },
  flux: { requestsPerMinute: 60, burstSize: 10 },
  dbt: { requestsPerMinute: 60, burstSize: 10 },
  metabase: { requestsPerMinute: 60, burstSize: 10 },
  superset: { requestsPerMinute: 60, burstSize: 10 },
  databricks: { requestsPerMinute: 60, burstSize: 10 },
  mlflow: { requestsPerMinute: 60, burstSize: 10 },
  vercel: { requestsPerMinute: 60, burstSize: 10 },
  netlify: { requestsPerMinute: 60, burstSize: 10 },
  stripe: { requestsPerMinute: 60, burstSize: 10 },
  mercury: { requestsPerMinute: 60, burstSize: 10 },
  raindrop: { requestsPerMinute: 60, burstSize: 10 },
  intercom: { requestsPerMinute: 60, burstSize: 10 },
  zendesk: { requestsPerMinute: 60, burstSize: 10 },
  lever: { requestsPerMinute: 60, burstSize: 10 },
  greenhouse: { requestsPerMinute: 60, burstSize: 10 },
  pipedrive: { requestsPerMinute: 60, burstSize: 10 },
  stackoverflow: { requestsPerMinute: 60, burstSize: 10 },
  zotero: { requestsPerMinute: 60, burstSize: 10 },
  mendeley: { requestsPerMinute: 60, burstSize: 10 },
  dependencytrack: { requestsPerMinute: 60, burstSize: 10 },
  elasticsearch: { requestsPerMinute: 60, burstSize: 10 },
  airflow: { requestsPerMinute: 60, burstSize: 10 },
  prefect: { requestsPerMinute: 60, burstSize: 10 },
  dagster: { requestsPerMinute: 60, burstSize: 10 },
  ramp: { requestsPerMinute: 60, burstSize: 10 },
  // Vantage documents 1,000 requests per hour (about 16 per minute), shared with the owner's own automation.
  vantage: { requestsPerMinute: 16, burstSize: 2 },
  // Daily cost reports: a few paged requests per run. Anthropic asks for at most one request a minute sustained.
  openai_billing: { requestsPerMinute: 10, burstSize: 3 },
  anthropic_billing: { requestsPerMinute: 1, burstSize: 5 },
  backstage: { requestsPerMinute: 60, burstSize: 10 },
  statsig: { requestsPerMinute: 60, burstSize: 10 },
  prometheus: { requestsPerMinute: 60, burstSize: 10 },
  // One query, a few polls and result pages per month read; BigQuery REST allows far more.
  gcp_billing: { requestsPerMinute: 30, burstSize: 5 },
  bigquery_jobs: { requestsPerMinute: 30, burstSize: 5 },
  snowflake_usage: { requestsPerMinute: 30, burstSize: 5 },
  databricks_usage: { requestsPerMinute: 30, burstSize: 5 },
  cloudhealth: { requestsPerMinute: 30, burstSize: 5 },
  flexera: { requestsPerMinute: 30, burstSize: 5 },
  cloud_carbon_footprint: { requestsPerMinute: 30, burstSize: 5 },
  climatiq: { requestsPerMinute: 30, burstSize: 5 },
  // The owner's own cluster service: one paged request per sync, so a low limit is plenty.
  opencost: { requestsPerMinute: 30, burstSize: 5 },
  kubecost: { requestsPerMinute: 30, burstSize: 5 },
  zoom: { requestsPerMinute: 60, burstSize: 10 },
  hubspot: { requestsPerMinute: 100, burstSize: 10 },
  miro: { requestsPerMinute: 60, burstSize: 10 },
  canva: { requestsPerMinute: 60, burstSize: 10 },
  figma: { requestsPerMinute: 60, burstSize: 10 },
  salesforce: { requestsPerMinute: 60, burstSize: 10 },
  bigquery: { requestsPerMinute: 40, burstSize: 8 },
  athena: { requestsPerMinute: 40, burstSize: 8 },
  cloudwatch: { requestsPerMinute: 40, burstSize: 8 },
  sagemaker: { requestsPerMinute: 40, burstSize: 8 },
  cloud_logging: { requestsPerMinute: 40, burstSize: 8 },
  vertex_ai: { requestsPerMinute: 40, burstSize: 8 },
  great_expectations: { requestsPerMinute: 60, burstSize: 10 },
  imap: { requestsPerMinute: 60, burstSize: 10 },
  fastmail: { requestsPerMinute: 60, burstSize: 10 },
  protonmail: { requestsPerMinute: 60, burstSize: 10 },
  snowflake: { requestsPerMinute: 60, burstSize: 10 },
  tableau: { requestsPerMinute: 60, burstSize: 10 },
  looker: { requestsPerMinute: 60, burstSize: 10 },
  powerbi: { requestsPerMinute: 60, burstSize: 10 },
  montecarlo: { requestsPerMinute: 60, burstSize: 10 },
  bigeye: { requestsPerMinute: 60, burstSize: 10 },
  workday: { requestsPerMinute: 60, burstSize: 10 },
  // iCloud IMAP: Apple imposes no documented rate limit; 60 rpm / burst 10 is
  // conservative and consistent with the other IMAP-family connectors.
  apple: { requestsPerMinute: 60, burstSize: 10 },
};

type BucketState = {
  tokens: number;
  lastRefillMs: number;
  penaltyUntilMs: number;
  /** Until when the caller whose turn it is sleeps. */
  sleepingUntilMs: number;
  quota: ProviderQuota;
};

function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal !== undefined) return delay(ms, undefined, { signal });
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class ProviderMutex {
  private tail: Promise<void> = Promise.resolve();

  /**
   * Runs `fn` once every earlier holder has settled. `fn` may be synchronous: it runs as a `.then`
   * callback either way, so a thrown error still rejects the returned promise and still releases
   * the lock for the next holder, exactly as an `async` `fn` would.
   */
  runExclusive<T>(fn: () => T | Promise<T>): Promise<T> {
    let release!: () => void;
    const ready = new Promise<void>((r) => {
      release = r;
    });
    const run = this.tail.then(() => ready).then(fn);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    queueMicrotask(release);
    return run;
  }
}

function mergeQuota(
  provider: Provider,
  overrides?: Partial<Record<Provider, ProviderQuota>>,
): ProviderQuota {
  const base = DEFAULT_QUOTAS[provider];
  const o = overrides?.[provider];
  if (o === undefined) {
    return { ...base };
  }
  return {
    requestsPerMinute: o.requestsPerMinute ?? base.requestsPerMinute,
    burstSize: o.burstSize ?? base.burstSize,
  };
}

function refill(state: BucketState, now: number): void {
  if (now < state.penaltyUntilMs) {
    return;
  }
  const elapsed = Math.max(0, now - state.lastRefillMs);
  const ratePerMs = state.quota.requestsPerMinute / 60_000;
  state.tokens = Math.min(state.quota.burstSize, state.tokens + elapsed * ratePerMs);
  state.lastRefillMs = now;
}

export class ProviderRateLimiter {
  private readonly states = new Map<Provider, BucketState>();
  private readonly mutexes = new Map<Provider, ProviderMutex>();
  private readonly nowFn: () => number;

  constructor(
    quotaOverrides?: Partial<Record<Provider, ProviderQuota>>,
    now: () => number = () => Date.now(),
  ) {
    this.nowFn = now;
    const t = now();
    for (const p of Object.keys(DEFAULT_QUOTAS) as Provider[]) {
      const quota = mergeQuota(p, quotaOverrides);
      this.states.set(p, {
        tokens: quota.burstSize,
        lastRefillMs: t,
        penaltyUntilMs: 0,
        sleepingUntilMs: 0,
        quota,
      });
    }
  }

  private mutexFor(provider: Provider): ProviderMutex {
    let m = this.mutexes.get(provider);
    if (m === undefined) {
      m = new ProviderMutex();
      this.mutexes.set(provider, m);
    }
    return m;
  }

  private stateFor(provider: Provider): BucketState {
    const s = this.states.get(provider);
    if (s === undefined) {
      throw new Error("Unknown rate-limit provider");
    }
    return s;
  }

  /** The bucket a request for `tokens` may be served from; an impossible request throws. */
  private stateForRequest(provider: Provider, tokens: number): BucketState {
    if (!Number.isInteger(tokens) || tokens < 1) {
      throw new Error("acquire tokens must be a positive integer");
    }
    const state = this.stateFor(provider);
    if (tokens > state.quota.burstSize) {
      throw new Error("acquire exceeds provider burstSize");
    }
    return state;
  }

  /**
   * Waits for `tokens` and takes them. With a `signal`, an abort ends the wait at once, also behind
   * other callers, takes no token and leaves the bucket free for the next caller. `onWait` hears
   * until when a wait of more than a second lasts, as far as is known.
   */
  async acquire(
    provider: Provider,
    tokens = 1,
    signal?: AbortSignal,
    onWait?: (untilMs: number) => void,
  ): Promise<void> {
    const state = this.stateForRequest(provider, tokens);
    signal?.throwIfAborted();
    // Behind a caller that sleeps, this one waits too, long before its own turn is looked at.
    this.announceWait(Math.max(state.penaltyUntilMs, state.sleepingUntilMs), onWait);
    const taken = this.mutexFor(provider).runExclusive(async () => {
      await this.acquireUnderLock(provider, tokens, signal, onWait);
    });
    await (signal === undefined ? taken : orAborted(taken, signal));
  }

  /**
   * Non-blocking token attempt: takes `tokens` immediately and returns `true` if they are
   * available right now; otherwise takes nothing and returns `false`. Never sleeps and never
   * loops — unlike `acquire`, a caller that gives up on `false` leaves NOTHING behind: no queued
   * mutex hold, no eventual token still to be taken later.
   *
   * Exists for a caller that wants to poll with its OWN bounded backoff instead of joining
   * `acquire`'s blocking queue (`sync/targeted-fetch.ts`). `acquire`'s retry loop runs entirely
   * inside `runExclusive`, holding the per-provider mutex for the whole wait — so N callers that
   * each call `acquire` and then abandon it (e.g. a caller-facing timeout) still queue N
   * full-wait-duration mutex holds, and a legitimate acquirer behind them waits behind all N
   * (measured: 12 abandoned callers turned a 106ms baseline `acquire` into 1366ms). `tryAcquire`'s
   * mutex hold is a single synchronous check-and-maybe-decrement — released before any wait would
   * ever start — so any number of concurrent pollers never serialize a legitimate `acquire`
   * behind them.
   */
  async tryAcquire(provider: Provider, tokens = 1): Promise<boolean> {
    const state = this.stateForRequest(provider, tokens);
    return this.mutexFor(provider).runExclusive(() => {
      const now = this.nowFn();
      if (now < state.penaltyUntilMs) {
        return false;
      }
      refill(state, now);
      if (state.tokens >= tokens) {
        state.tokens -= tokens;
        return true;
      }
      return false;
    });
  }

  private async acquireUnderLock(
    provider: Provider,
    tokens: number,
    signal: AbortSignal | undefined,
    onWait: ((untilMs: number) => void) | undefined,
  ): Promise<void> {
    const state = this.stateFor(provider);
    const sleepUntil = async (untilMs: number, now: number): Promise<void> => {
      state.sleepingUntilMs = untilMs;
      this.announceWait(untilMs, onWait);
      try {
        await sleepMs(untilMs - now, signal);
      } finally {
        // An aborted wait is over too: the next caller must not be told of it.
        state.sleepingUntilMs = 0;
      }
    };
    for (;;) {
      signal?.throwIfAborted();
      const now = this.nowFn();
      if (now < state.penaltyUntilMs) {
        await sleepUntil(state.penaltyUntilMs, now);
        continue;
      }
      refill(state, now);
      if (state.tokens >= tokens) {
        state.tokens -= tokens;
        return;
      }
      const deficit = tokens - state.tokens;
      const ratePerMs = state.quota.requestsPerMinute / 60_000;
      const waitMs = Math.ceil(deficit / ratePerMs);
      await sleepUntil(now + Math.max(1, waitMs), now); // NOSONAR S9382: token-bucket wait - each pass re-reads the clock after the previous sleep to see whether enough tokens have refilled
    }
  }

  private announceWait(untilMs: number, onWait: ((untilMs: number) => void) | undefined): void {
    if (untilMs - this.nowFn() > ANNOUNCED_WAIT_MS) onWait?.(untilMs);
  }

  /** The same buckets for one run, whose requests and waits are reported to `hooks`. */
  observedBy(hooks: Pick<ProgressHooks, "request">): ProviderRateLimiter {
    const observed = Object.create(this) as ProviderRateLimiter;
    observed.acquire = async (provider, tokens, signal) => {
      const request = hooks.request();
      try {
        await this.acquire(provider, tokens, signal, request.waits);
      } finally {
        request.done();
      }
    };
    return observed;
  }

  penalise(provider: Provider, retryAfterMs: number): void {
    if (!Number.isFinite(retryAfterMs) || retryAfterMs < 0) {
      return;
    }
    void this.mutexFor(provider).runExclusive(() => {
      const state = this.stateFor(provider);
      const now = this.nowFn();
      state.tokens = 0;
      state.penaltyUntilMs = Math.max(state.penaltyUntilMs, now + Math.floor(retryAfterMs));
      state.lastRefillMs = now;
    });
  }
}
