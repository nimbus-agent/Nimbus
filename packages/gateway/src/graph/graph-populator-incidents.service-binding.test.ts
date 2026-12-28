import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { EMPTY_NIMBUS_VAULT, syncTestContext } from "../connectors/connector-sync-test-helpers.ts";
import { syncPagerdutyIncidentItems } from "../connectors/pagerduty-sync.ts";
import { mapVercelDeploymentToItem } from "../connectors/vercel-deployment-mapping.ts";
import { NO_INCIDENT_BINDINGS, type ServiceConfig } from "../metrics/dora-config.ts";
import { buildServiceIdentityResolver } from "../metrics/service-identity.ts";
import type { SyncContext } from "../sync/types.ts";
import { correlations, freshDb, HOUR } from "./testing/graph-populator-incidents.test-helpers.ts";

// ---------------------------------------------------------------------------
// Service-identity binding (SyncContext.resolveServiceId): the real-world
// case neither PagerDuty nor Vercel writes a plain `metadata.service` key,
// so correlation only fires when the [metrics.dora.<id>]/[ci.service.<id>]
// binding resolves both sides to the same nimbus service id.
// ---------------------------------------------------------------------------

const CHECKOUT_SERVICE_CONFIG: ServiceConfig = {
  serviceId: "checkout",
  repos: [{ provider: "github", providerId: "acme/checkout" }],
  pagerdutyServices: ["PSVC1"],
  deployWorkflowPattern: /^Deploy/,
  incidentWindowMinutes: 60,
  excludePrLabels: [],
  deployEnvironments: ["prod"],
  severityP1Aliases: ["P1"],
  ...NO_INCIDENT_BINDINGS,
};

function ctxWithResolver(db: Database, configs: Map<string, ServiceConfig>): SyncContext {
  // resolveServiceId goes THROUGH the builder: `upsertItem` closes over it, so setting it on the
  // result afterwards would leave the capability using the old value — the same trap as `depth`.
  return syncTestContext(
    db,
    EMPTY_NIMBUS_VAULT,
    "pagerduty",
    "full",
    buildServiceIdentityResolver(configs),
  );
}

test("a PagerDuty incident (pagerduty_service_id) and a Vercel deployment (repo) bind to the same nimbus service via resolveServiceId and correlate", () => {
  const db = freshDb();
  const t = Date.now();
  const configs = new Map([["checkout", CHECKOUT_SERVICE_CONFIG]]);
  const ctx = ctxWithResolver(db, configs);

  // Real `buildPagerdutyMetadata`-shaped raw incident payload: carries
  // `pagerduty_service_id`, never a plain `service` key.
  const incidentRaw = {
    id: "PD-1",
    title: "Checkout 500s",
    status: "triggered",
    html_url: "https://acme.pagerduty.com/incidents/PD-1",
    created_at: new Date(t + HOUR).toISOString(),
    updated_at: new Date(t + HOUR).toISOString(),
    service: { id: "PSVC1" },
    priority: { name: "P1" },
    urgency: "high",
  };
  syncPagerdutyIncidentItems(ctx, [incidentRaw], "1970-01-01T00:00:00Z", t + HOUR, new Map());

  // Real `mapVercelDeploymentToItem`-shaped raw deployment payload: the
  // git-integrated `meta` block carries the owning GitHub repo, never a
  // plain `service` key.
  const deploymentRaw = {
    uid: "dpl_123",
    name: "checkout-web",
    readyState: "READY",
    target: "production",
    url: "checkout-web.vercel.app",
    inspectorUrl: "https://vercel.com/acme/checkout-web/dpl_123",
    created: t,
    meta: {
      githubCommitSha: "abc123def456",
      githubCommitMessage: "Fix checkout bug",
      githubCommitRef: "main",
      githubOrg: "acme",
      githubRepo: "checkout",
    },
    creator: { username: "alice" },
  };
  const mapped = mapVercelDeploymentToItem(deploymentRaw, { syncedAt: t });
  if (mapped === null) throw new Error("mapVercelDeploymentToItem returned null");
  ctx.upsertItem(mapped);

  expect(correlations(db)).toEqual([
    { from: "deployment:vercel:dpl_123", to: "incident:pagerduty:PD-1" },
  ]);
});

test("without resolveServiceId wired, the same PagerDuty/Vercel pair emits no correlation (proves the fix is load-bearing)", () => {
  const db = freshDb();
  const t = Date.now();
  // No `resolveServiceId` on the context: exercises the pre-fix production
  // shape, `syncTestContext` builds a SyncContext with the field absent.
  // Bound, but with NO resolver — the point of these two tests is the absent resolver, not an
  // absent capability.
  const ctx = syncTestContext(db, EMPTY_NIMBUS_VAULT, "pagerduty");

  const incidentRaw = {
    id: "PD-1",
    title: "Checkout 500s",
    status: "triggered",
    created_at: new Date(t + HOUR).toISOString(),
    updated_at: new Date(t + HOUR).toISOString(),
    service: { id: "PSVC1" },
    priority: { name: "P1" },
    urgency: "high",
  };
  syncPagerdutyIncidentItems(ctx, [incidentRaw], "1970-01-01T00:00:00Z", t + HOUR, new Map());

  const deploymentRaw = {
    uid: "dpl_123",
    name: "checkout-web",
    readyState: "READY",
    created: t,
    meta: { githubOrg: "acme", githubRepo: "checkout" },
  };
  const mapped = mapVercelDeploymentToItem(deploymentRaw, { syncedAt: t });
  if (mapped === null) throw new Error("mapVercelDeploymentToItem returned null");
  ctx.upsertItem(mapped);

  expect(correlations(db)).toEqual([]);
});

test("fallback preserved: with no resolver supplied, metadata.service still correlates exactly as before", () => {
  const db = freshDb();
  const t = Date.now();
  // Bound, but with NO resolver — the point of these two tests is the absent resolver, not an
  // absent capability.
  const ctx = syncTestContext(db, EMPTY_NIMBUS_VAULT, "pagerduty");
  expect(ctx.resolveServiceId).toBeUndefined();

  ctx.upsertItem({
    service: "github",
    type: "deployment",
    externalId: "deploy-fallback",
    title: "Deploy checkout v3",
    bodyPreview: "",
    modifiedAt: t,
    syncedAt: t,
    metadata: { service: "checkout" },
  });
  ctx.upsertItem({
    service: "pagerduty",
    type: "incident",
    externalId: "PD-fallback",
    title: "Checkout 500s",
    bodyPreview: "",
    modifiedAt: t + HOUR,
    syncedAt: t + HOUR,
    metadata: { service: "checkout" },
  });

  expect(correlations(db)).toEqual([
    { from: "deployment:github:deploy-fallback", to: "incident:pagerduty:PD-fallback" },
  ]);
});

// ---------------------------------------------------------------------------
// I-1: a Vercel preview deployment must not correlate — a git-integrated
// Vercel project creates a preview deployment on every push, so left
// unfiltered they numerically dominate and drown out real prod correlations.
// ---------------------------------------------------------------------------

test("I-1: a Vercel preview deployment does not correlate, but a production deployment of the same repo does", () => {
  const db = freshDb();
  const t = Date.now();
  const configs = new Map([["checkout", CHECKOUT_SERVICE_CONFIG]]);
  const ctx = ctxWithResolver(db, configs);

  const incidentRaw = {
    id: "PD-1",
    title: "Checkout 500s",
    status: "triggered",
    created_at: new Date(t + HOUR).toISOString(),
    updated_at: new Date(t + HOUR).toISOString(),
    service: { id: "PSVC1" },
    priority: { name: "P1" },
    urgency: "high",
  };
  syncPagerdutyIncidentItems(ctx, [incidentRaw], "1970-01-01T00:00:00Z", t + HOUR, new Map());

  const previewRaw = {
    uid: "dpl_preview",
    name: "checkout-web",
    readyState: "READY",
    target: "preview",
    created: t,
    meta: { githubOrg: "acme", githubRepo: "checkout" },
  };
  const previewMapped = mapVercelDeploymentToItem(previewRaw, { syncedAt: t });
  if (previewMapped === null) throw new Error("mapVercelDeploymentToItem returned null");
  ctx.upsertItem(previewMapped);

  const prodRaw = {
    uid: "dpl_prod",
    name: "checkout-web",
    readyState: "READY",
    target: "production",
    created: t,
    meta: { githubOrg: "acme", githubRepo: "checkout" },
  };
  const prodMapped = mapVercelDeploymentToItem(prodRaw, { syncedAt: t });
  if (prodMapped === null) throw new Error("mapVercelDeploymentToItem returned null");
  ctx.upsertItem(prodMapped);

  expect(correlations(db)).toEqual([
    { from: "deployment:vercel:dpl_prod", to: "incident:pagerduty:PD-1" },
  ]);
});

// F2: a deployment with no environment signal at all now resolves EXCLUDED
// (fail CLOSED), not bound. Was "fail-open decision" before F2 — see
// service-identity.ts's F2 doc comment for why the "Vercel always writes
// target" assumption this used to rely on is not trustworthy.
test("F2: a deployment with no environment signal at all does not correlate (fails closed)", () => {
  const db = freshDb();
  const t = Date.now();
  const configs = new Map([["checkout", CHECKOUT_SERVICE_CONFIG]]);
  const ctx = ctxWithResolver(db, configs);

  ctx.upsertItem({
    service: "github",
    type: "deployment",
    externalId: "deploy-no-env-signal",
    title: "Deploy checkout",
    bodyPreview: "",
    modifiedAt: t,
    syncedAt: t,
    metadata: { repo: "acme/checkout" },
  });
  ctx.upsertItem({
    service: "pagerduty",
    type: "incident",
    externalId: "PD-no-env-signal",
    title: "Checkout 500s",
    bodyPreview: "",
    modifiedAt: t + HOUR,
    syncedAt: t + HOUR,
    metadata: { pagerduty_service_id: "PSVC1" },
  });

  expect(correlations(db)).toEqual([]);
});

// F2: keep proving the converse — a deployment WITH a production signal
// still correlates, so F2's fail-closed change didn't just silence
// everything.
test("F2: a deployment with an explicit production environment still correlates", () => {
  const db = freshDb();
  const t = Date.now();
  const configs = new Map([["checkout", CHECKOUT_SERVICE_CONFIG]]);
  const ctx = ctxWithResolver(db, configs);

  ctx.upsertItem({
    service: "github",
    type: "deployment",
    externalId: "deploy-with-env-signal",
    title: "Deploy checkout",
    bodyPreview: "",
    modifiedAt: t,
    syncedAt: t,
    metadata: { repo: "acme/checkout", environment: "prod" },
  });
  ctx.upsertItem({
    service: "pagerduty",
    type: "incident",
    externalId: "PD-with-env-signal",
    title: "Checkout 500s",
    bodyPreview: "",
    modifiedAt: t + HOUR,
    syncedAt: t + HOUR,
    metadata: { pagerduty_service_id: "PSVC1" },
  });

  expect(correlations(db)).toEqual([
    {
      from: "deployment:github:deploy-with-env-signal",
      to: "incident:pagerduty:PD-with-env-signal",
    },
  ]);
});

// ---------------------------------------------------------------------------
// F1: `resolveServiceId` returning "excluded" must bind nothing — the graph
// populator must NOT fall back to `metadata.service` in that case. A bare
// `undefined` couldn't tell "explicitly excluded" apart from "no binding
// known", and the `?? stringField(row.metadata, "service")` fallback
// silently re-bound a gate-excluded preview deployment from
// `metadata.service`, producing the exact false causal edge I-1 exists to
// prevent.
// ---------------------------------------------------------------------------

test("F1: a Vercel preview deployment carrying metadata.service does not correlate — the environment-gate exclusion is not bypassed by the metadata.service fallback", () => {
  const db = freshDb();
  const t = Date.now();
  const configs = new Map([["checkout", CHECKOUT_SERVICE_CONFIG]]);
  const ctx = ctxWithResolver(db, configs);

  ctx.upsertItem({
    service: "vercel",
    type: "deployment",
    externalId: "dpl_preview",
    title: "Deploy checkout (preview)",
    bodyPreview: "",
    modifiedAt: t,
    syncedAt: t,
    metadata: { repo: "acme/checkout", target: "preview", service: "checkout" },
  });
  ctx.upsertItem({
    service: "pagerduty",
    type: "incident",
    externalId: "PD-f1",
    title: "Checkout 500s",
    bodyPreview: "",
    modifiedAt: t + HOUR,
    syncedAt: t + HOUR,
    metadata: { pagerduty_service_id: "PSVC1" },
  });

  expect(correlations(db)).toEqual([]);
});

test("F1: a deployment resolveServiceId can't claim (unknown) still falls back to metadata.service, unchanged", () => {
  const db = freshDb();
  const t = Date.now();
  // No ServiceConfig binds "acme/other" or "PSVC-OTHER" — the resolver
  // returns `unknown` for this deployment, which must still fall back.
  const configs = new Map([["checkout", CHECKOUT_SERVICE_CONFIG]]);
  const ctx = ctxWithResolver(db, configs);

  ctx.upsertItem({
    service: "github",
    type: "deployment",
    externalId: "deploy-unknown-binding",
    title: "Deploy other",
    bodyPreview: "",
    modifiedAt: t,
    syncedAt: t,
    metadata: { service: "other-service" },
  });
  ctx.upsertItem({
    service: "pagerduty",
    type: "incident",
    externalId: "PD-unknown-binding",
    title: "Other 500s",
    bodyPreview: "",
    modifiedAt: t + HOUR,
    syncedAt: t + HOUR,
    metadata: { service: "other-service" },
  });

  expect(correlations(db)).toEqual([
    {
      from: "deployment:github:deploy-unknown-binding",
      to: "incident:pagerduty:PD-unknown-binding",
    },
  ]);
});
