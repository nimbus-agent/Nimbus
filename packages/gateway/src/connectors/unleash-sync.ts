import type { FeatureFlagBinding } from "../metrics/dora-config.ts";
import { dropTrailingSlashes } from "../string/strip-trailing-slashes.ts";
import {
  syncPassCursorHttpEmpty,
  syncPassCursorParseEmpty,
  syncPassCursorSuccess,
} from "../sync/pass-cursor-sync-result.ts";
import { type Syncable, type SyncContext, type SyncResult, syncNoopResult } from "../sync/types.ts";
import { connectorFetch } from "./_lib/fetch-outcome.ts";
import { upsertMapped } from "./_lib/paginated-sync.ts";
import { optionalRead } from "./flag-change.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { asRecord, stringField } from "./unknown-record.ts";
import { mapUnleashFeatureToItem } from "./unleash-feature-mapping.ts";

const SERVICE_ID = "unleash";
const CURSOR_PREFIX = "nimbus-unleash1:";
/** Projects a pass walks at most, and flags indexed per project (Unleash's list is not paginated). */
export const UNLEASH_MAX_PROJECTS = 100;
export const UNLEASH_MAX_FEATURES_PER_PROJECT = 2000;
/**
 * Bound flags whose event history a pass reads (one request each, under Unleash's 60-a-minute
 * limit). A bound flag past it has no recorded change time that pass.
 */
export const UNLEASH_MAX_EVENT_LOOKUPS = 200;
/** Event types that change how a flag behaves; favourites, tags, links, stale markers and imports do not. */
export const UNLEASH_CHANGE_EVENT_TYPES: ReadonlySet<string> = new Set([
  "feature-created",
  "feature-updated",
  "feature-metadata-updated",
  "feature-variants-updated",
  "feature-environment-variants-updated",
  "feature-strategy-update",
  "feature-strategy-add",
  "feature-strategy-remove",
  "strategy-order-changed",
  "feature-environment-enabled",
  "feature-environment-disabled",
  "feature-archived",
  "feature-revived",
  "feature-type-updated",
  "feature-project-change",
  "feature-dependency-added",
  "feature-dependency-removed",
  "feature-dependencies-removed",
  "feature-payload-schema-updated",
  "feature-payload-schema-deleted",
  "feature-completed",
  "feature-uncompleted",
]);

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

type UnleashCursorV1 = { pass: number };

function pass1Cursor(): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, { pass: 1 } satisfies UnleashCursorV1);
}

export type UnleashSyncableOptions = {
  ensureUnleashMcpRunning: () => Promise<void>;
  /** The `feature_flags` bindings, read once a pass; only `unleash:` ones are looked up. */
  flagBindings?: () => readonly FeatureFlagBinding[];
};

interface UnleashCreds {
  readonly root: string;
  readonly token: string;
}

/**
 * The instance root from the stored `unleash.api_url`, by the connector's own rule
 * (`unleashInstanceRoot`): https, or plain http only to a loopback host; no credentials, query or
 * fragment; a sub-path kept and a trailing `/api` dropped. `null` refuses it: the sync then does
 * nothing, so the token never travels in clear text or to a URL the connector would refuse.
 */
export function unleashSyncRoot(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const loopbackHttp = u.protocol === "http:" && LOOPBACK_HOSTS.has(u.hostname);
  if (u.protocol !== "https:" && !loopbackHttp) return null;
  if (u.username !== "" || u.password !== "") return null;
  if (u.search !== "" || u.hash !== "" || raw.includes("?") || raw.includes("#")) return null;
  const path = dropTrailingSlashes(u.pathname).replace(/\/api$/, "");
  return `${u.origin}${path}`;
}

async function loadCreds(ctx: SyncContext): Promise<UnleashCreds | null> {
  const url = (await ctx.getSecret("api_url"))?.trim() ?? "";
  const token = (await ctx.getSecret("token"))?.trim() ?? "";
  if (url === "" || token === "") return null;
  const root = unleashSyncRoot(url);
  if (root === null) {
    ctx.logger.warn({ serviceId: SERVICE_ID }, "unleash.api_url is not an https URL; sync skipped");
    return null;
  }
  return { root, token };
}

function unGet(ctx: SyncContext, creds: UnleashCreds, path: string) {
  // The bare token with no scheme, as the connector and Unleash's Admin API examples send it.
  return connectorFetch(ctx, SERVICE_ID, `${creds.root}/api/admin${path}`, {
    headers: { Authorization: creds.token, Accept: "application/json" },
  });
}

interface UnleashProject {
  readonly id: string;
  readonly name: string;
}

function extractProjects(parsed: unknown): UnleashProject[] {
  const list = asRecord(parsed)?.["projects"];
  const out: UnleashProject[] = [];
  for (const p of Array.isArray(list) ? list : []) {
    const row = asRecord(p);
    const id = row === undefined ? undefined : stringField(row, "id");
    if (row === undefined || id === undefined || id === "") continue;
    out.push({ id, name: stringField(row, "name") ?? id });
    if (out.length === UNLEASH_MAX_PROJECTS) break;
  }
  return out;
}

function extractFeatures(parsed: unknown): unknown[] {
  const list = asRecord(parsed)?.["features"];
  return Array.isArray(list) ? list.slice(0, UNLEASH_MAX_FEATURES_PER_PROJECT) : [];
}

function readBindings(ctx: SyncContext, options: UnleashSyncableOptions): FeatureFlagBinding[] {
  try {
    return (options.flagBindings?.() ?? []).filter((b) => b.service === "unleash");
  } catch (err) {
    ctx.logger.warn(
      { serviceId: SERVICE_ID, err: String(err) },
      "feature_flags bindings unreadable; no Unleash change times this pass",
    );
    return [];
  }
}

/** The bound flag names of one project's list, in list order, de-duplicated. */
function boundNames(
  features: readonly unknown[],
  projectId: string,
  bindings: readonly FeatureFlagBinding[],
): string[] {
  const mine = bindings.filter((b) => b.project === projectId);
  if (mine.length === 0) return [];
  const all = mine.some((b) => b.flag === null);
  const named = new Set(mine.map((b) => b.flag));
  const out = new Set<string>();
  for (const f of features) {
    const row = asRecord(f);
    const name = row === undefined ? undefined : stringField(row, "name");
    if (name !== undefined && name !== "" && (all || named.has(name))) out.add(name);
  }
  return [...out];
}

/** The newest change event's time in an events reply, or `null` (ordering is unspecified). */
function newestChange(parsed: unknown): number | null {
  const events = asRecord(parsed)?.["events"];
  let best: number | null = null;
  for (const e of Array.isArray(events) ? events : []) {
    const row = asRecord(e);
    const type = row === undefined ? undefined : stringField(row, "type");
    if (row === undefined || type === undefined || !UNLEASH_CHANGE_EVENT_TYPES.has(type)) continue;
    const at = Date.parse(stringField(row, "createdAt") ?? "");
    if (Number.isFinite(at) && (best === null || at > best)) best = at;
  }
  return best;
}

export function createUnleashSyncable(options: UnleashSyncableOptions): Syncable {
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 10 * 60 * 1000,
    initialSyncDepthDays: 30,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureUnleashMcpRunning();
      const creds = await loadCreds(ctx);
      if (creds === null) return syncNoopResult(cursor, t0);

      const projects = await unGet(ctx, creds, "/projects");
      let totalBytes = projects.bytes;
      if (projects.kind !== "ok") {
        return projects.kind === "http_error"
          ? syncPassCursorHttpEmpty(t0, totalBytes, cursor, pass1Cursor())
          : syncPassCursorParseEmpty(t0, totalBytes, pass1Cursor());
      }

      const now = Date.now();
      const bindings = readBindings(ctx, options);
      let lookups = 0;
      let totalUpserted = 0;
      for (const project of extractProjects(projects.parsed)) {
        const path = `/projects/${encodeURIComponent(project.id)}/features`;
        const outcome = await unGet(ctx, creds, path); // NOSONAR S9382: one project at a time through the shared Unleash rate limiter; the project list is capped at UNLEASH_MAX_PROJECTS
        totalBytes += outcome.bytes;
        if (outcome.kind !== "ok") continue;
        const features = extractFeatures(outcome.parsed);
        const changedAtMs = new Map<string, number | null>();
        for (const name of boundNames(features, project.id, bindings)) {
          if (lookups === UNLEASH_MAX_EVENT_LOOKUPS) break;
          lookups += 1;
          const read = () => unGet(ctx, creds, `/events/${encodeURIComponent(name)}`);
          const events = await optionalRead(read); // NOSONAR S9382: one bound flag at a time through the shared Unleash rate limiter; capped at UNLEASH_MAX_EVENT_LOOKUPS a pass
          totalBytes += events.bytes;
          changedAtMs.set(name, events.kind === "ok" ? newestChange(events.parsed) : null);
        }
        totalUpserted += upsertMapped(ctx, features, (f) =>
          mapUnleashFeatureToItem(f, {
            root: creds.root,
            projectId: project.id,
            projectName: project.name,
            syncedAt: now,
            changedAtMs,
          }),
        );
      }
      return syncPassCursorSuccess(t0, totalBytes, pass1Cursor(), totalUpserted);
    },
  };
}
