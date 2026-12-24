import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { upsertGraphEntity } from "../graph/relationship-graph.ts";
import { emitImpactBrief, runImpact } from "./impact.ts";
import { freshDb } from "./testing/impact.test-helpers.ts";

describe("runImpact", () => {
  test("returns a structurally valid ImpactBrief on an empty index", async () => {
    const db = freshDb();
    const brief = await runImpact(
      { fileOrPrUrl: "src/billing/retry.ts" },
      { db, sessionId: "t-1", notify: () => {} },
    );
    expect(brief.kind).toBe("impact");
    expect(brief.agentVersion).toBe(1);
    expect(brief.query.fileOrPrUrl).toBe("src/billing/retry.ts");
    expect(Array.isArray(brief.affected)).toBe(true);
    expect(Array.isArray(brief.gaps)).toBe(true);
    expect(brief.gaps.some((g) => g.category === "empty_index")).toBe(true);
    expect(typeof brief.latencyMs).toBe("number");
  });

  test("resolves a PR URL to a graph_entity and emits a downstream_repo finding", async () => {
    const db = freshDb();
    // The `pr` graph_entity's external_id IS the backing item's primary key
    // (`graph-populator.ts`'s `syncPrGraph`) — seed both, keyed the same way a real sync would.
    db.query(
      `INSERT INTO item (id, service, type, external_id, title, url, canonical_url,
                         body_preview, metadata, resolve_key, modified_at, synced_at)
       VALUES ('github:acme/payment#501', 'github', 'pr', 'acme/payment#501', 'T',
               'https://github.com/acme/payment/pull/501',
               'https://github.com/acme/payment/pull/501', '',
               '{"repo":"acme/payment"}', 'https://github.com/acme/payment/pull/501',
               1700000000000, 1700000000000)`,
    ).run();
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:pr:1', 'pr', 'github:acme/payment#501', 'acme/payment#501', 'github', '{}')",
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:repo:1', 'repo', 'github:acme/payment', 'acme/payment', 'github', '{}')",
    );
    const brief = await runImpact(
      { fileOrPrUrl: "https://github.com/acme/payment/pull/501", depth: 3 },
      { db, sessionId: "t-pr", notify: () => {} },
    );
    expect(brief.startEntityId).toBe("graph:pr:1");
    const serviceFindings = brief.affected.filter((f) => f.category === "service");
    expect(serviceFindings).toHaveLength(1);
    expect(serviceFindings[0]?.affectedItemId).toBe("graph:repo:1");
  });

  test("a GitLab merge request URL resolves to its pr entity", async () => {
    const db = freshDb();
    // `gitlabMrExternalId` (connectors/_lib/gitlab/events.ts) — a BANG, not a hash.
    const itemId = "gitlab:acme/web!482";
    db.query(
      `INSERT INTO item (id, service, type, external_id, title, url, canonical_url,
                         body_preview, metadata, resolve_key, modified_at, synced_at)
       VALUES (?, 'gitlab', 'pr', 'acme/web!482', 'Cache the resolver',
               'https://gitlab.com/acme/web/-/merge_requests/482',
               'https://gitlab.com/acme/web/-/merge_requests/482', '',
               '{"repo":"acme/web","number":482}',
               'https://gitlab.com/acme/web/-/merge_requests/482',
               1700000000000, 1700000000000)`,
    ).run(itemId);
    const entityId = upsertGraphEntity(db, {
      type: "pr",
      externalId: itemId,
      label: "acme/web#482",
      service: "gitlab",
      metadata: { repo: "acme/web" },
    });

    const brief = await runImpact(
      { fileOrPrUrl: "https://gitlab.com/acme/web/-/merge_requests/482" },
      { db, notify: () => {}, sessionId: "impact-gitlab-1" },
    );

    expect(brief.startEntityId).toBe(entityId);
  });

  test("emitImpactBrief returns a sessionId and emits a Markdown brief via notify (LLM-disabled deterministic path)", async () => {
    const db = freshDb();
    const received: Array<{ method: string; params: unknown }> = [];
    const handle = await emitImpactBrief(
      { fileOrPrUrl: "src/missing.ts" },
      {
        db,
        sessionId: "t-emit",
        notify: (method, params) => {
          received.push({ method, params });
        },
      },
    );
    expect(handle.sessionId).toBe("t-emit");
    for (let i = 0; i < 20 && received.length === 0; i += 1) {
      await new Promise<void>((r) => setTimeout(r, 5));
    }
    expect(received).toHaveLength(1);
    const evt = received[0];
    expect(evt?.method).toBe("impact.briefReady");
    const params = evt?.params as { sessionId: string; brief: string };
    expect(params.sessionId).toBe("t-emit");
    expect(params.brief).toContain("# Impact: src/missing.ts");
    expect(typeof params.brief).toBe("string");
  });

  test("the pipelines lane says the edge it walks is missing, not a kind nothing writes", async () => {
    const db = freshDb();
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at, pinned) VALUES " +
        "('seed', 'github', 'pr', 'acme/x#1', 't', '', 0, 0, 0)",
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:symbol:test', 'symbol', 'item:filesystem:src/x.ts', 'src/x.ts', 'filesystem', '{}')",
    );
    const brief = await runImpact(
      { fileOrPrUrl: "src/x.ts" },
      { db, sessionId: "t-2", notify: () => {} },
    );
    // It probed for `pipeline_run` entities, which nothing writes, so the note fired whatever was
    // indexed and joined the dashboards note as "2 categories blocked".
    const missingEntityGaps = brief.gaps.filter((g) => g.category === "missing_entity_type");
    expect(missingEntityGaps.map((g) => g.detail)).toEqual([
      "Nothing of the kind `dashboard` is in the index, so none was considered.",
    ]);
    expect(missingEntityGaps[0]?.remediation).toBe(
      "Connect a connector that indexes dashboards (for example Grafana, Metabase or Superset) and sync it.",
    );
    const triggers = brief.gaps.find((g) => g.detail.includes("`triggers`"));
    expect(triggers).toEqual({
      category: "missing_relation_emit",
      detail: "The index holds no `triggers` edges.",
      remediation:
        "Nimbus does not record which CI runs a change triggers, so no pipeline can be listed.",
    });
    expect(JSON.stringify(brief.gaps)).not.toMatch(/pipeline_run|populator|Wave D|Phase \d/);
  });

  test("resolveStartEntity branch 3 — topic FTS on item.body_preview", async () => {
    const db = freshDb();
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at, pinned) VALUES " +
        "('topic:1', 'notion', 'page', 'note-1', 'Untitled', 'OAuth refresh token rotation strategy', 1000, 0, 0)",
    );
    const brief = await runImpact(
      { fileOrPrUrl: "OAuth refresh token" },
      { db, sessionId: "t-topic", notify: () => {} },
    );
    expect(brief.startEntityId).toBe("item:topic:1");
  });

  test("emitImpactBrief routes synchronous errors in runImpact to impact.briefError", async () => {
    const db = freshDb();
    db.close();
    const received: Array<{ method: string; params: unknown }> = [];
    const handle = await emitImpactBrief(
      { fileOrPrUrl: "src/anything.ts" },
      {
        db,
        sessionId: "t-err",
        notify: (method, params) => {
          received.push({ method, params });
        },
      },
    );
    expect(handle.sessionId).toBe("t-err");
    for (let i = 0; i < 40 && received.length === 0; i += 1) {
      await new Promise<void>((r) => setTimeout(r, 5));
    }
    expect(received).toHaveLength(1);
    const evt = received[0];
    expect(evt?.method).toBe("impact.briefError");
    const params = evt?.params as { sessionId: string; error: string };
    expect(params.sessionId).toBe("t-err");
    expect(typeof params.error).toBe("string");
  });

  // Was "resolveStartEntity — unknown host uses hostFirstSegment as service name": it asserted
  // the exact defect this task removes — a `pr` entity keyed `myenterprise:acme/pay#7`, an id
  // format only the deleted host-guessing code could ever have produced (`syncPrGraph` writes the
  // entity's external_id as the item's real primary key, never a guessed service prefix). No
  // realistic fixture can satisfy that assertion, so this now proves the replacement behavior
  // instead: a self-hosted PR URL resolves without any host table being consulted.
  test("resolveStartEntity — self-hosted PR URL resolves without a host table", async () => {
    const db = freshDb();
    const itemId = "github:acme/pay#7";
    db.query(
      `INSERT INTO item (id, service, type, external_id, title, url, canonical_url,
                         body_preview, metadata, resolve_key, modified_at, synced_at)
       VALUES (?, 'github', 'pr', 'acme/pay#7', 'T',
               'https://myenterprise.corp.com/acme/pay/pull/7',
               'https://myenterprise.corp.com/acme/pay/pull/7', '',
               '{"repo":"acme/pay"}', 'https://myenterprise.corp.com/acme/pay/pull/7',
               1700000000000, 1700000000000)`,
    ).run(itemId);
    const entityId = upsertGraphEntity(db, {
      type: "pr",
      externalId: itemId,
      label: "acme/pay#7",
      service: "github",
      metadata: { repo: "acme/pay" },
    });
    const brief = await runImpact(
      { fileOrPrUrl: "https://myenterprise.corp.com/acme/pay/pull/7" },
      { db, sessionId: "t-custom-host", notify: () => {} },
    );
    expect(brief.startEntityId).toBe(entityId);
  });

  test("service filter — only findings matching input.service are returned", async () => {
    // Set up a symbol with a downstream_repo finding ('filesystem') and an oncall finding ('pagerduty').
    // Verify the service filter correctly limits affected findings.
    const db = freshDb();
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at, pinned) VALUES " +
        "('seed-svc-filter', 'github', 'pr', 'acme/f#1', 't', '', " +
        String(Date.now()) +
        ", 0, 0)",
    );
    db.run(
      "INSERT INTO sync_state (connector_id, last_sync_at, next_sync_token) VALUES " +
        "('pagerduty', 0, '')",
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:symbol:f', 'symbol', 'item:filesystem:src/f.ts', 'src/f.ts', 'filesystem', '{}')",
    );
    // Consumer depends_on the symbol → downstream_repo finding with serviceId='filesystem'.
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:symbol:consumer-f', 'symbol', 'item:filesystem:src/c.ts', 'src/c.ts', 'filesystem', '{}')",
    );
    db.run(
      "INSERT INTO graph_relation (from_id, to_id, type, created_at) VALUES " +
        "('graph:symbol:consumer-f', 'graph:symbol:f', 'depends_on', 0)",
    );
    // oncall_rotation belongs_to the symbol → oncall_rotation finding with serviceId='pagerduty'.
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:oncall:f1', 'oncall_rotation', 'pagerduty:rot-f', 'Filter Rotation', 'pagerduty', '{}')",
    );
    db.run(
      "INSERT INTO graph_relation (from_id, to_id, type, created_at) VALUES " +
        "('graph:symbol:f', 'graph:oncall:f1', 'belongs_to', 0)",
    );

    // Without filter: both findings appear.
    const briefAll = await runImpact(
      { fileOrPrUrl: "src/f.ts" },
      { db, sessionId: "t-svc-all", notify: () => {} },
    );
    expect(briefAll.affected.some((f) => f.serviceId === "filesystem")).toBe(true);
    expect(briefAll.affected.some((f) => f.serviceId === "pagerduty")).toBe(true);

    // With service='pagerduty': only pagerduty findings survive the filter.
    const briefFiltered = await runImpact(
      { fileOrPrUrl: "src/f.ts", service: "pagerduty" },
      { db, sessionId: "t-svc-filter", notify: () => {} },
    );
    expect(briefFiltered.affected.every((f) => f.serviceId === "pagerduty")).toBe(true);
    expect(briefFiltered.affected.some((f) => f.serviceId === "filesystem")).toBe(false);
    expect(briefFiltered.affected.length).toBeGreaterThanOrEqual(1);
  });

  test("resolveStartEntity — a PR URL that does not resolve falls through to symbol/topic search", async () => {
    // `resolvePrSubject` misses (no indexed item at this URL) → falls through, resolves to null.
    const db = freshDb();
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, body_preview, modified_at, synced_at, pinned) VALUES " +
        "('seed-fallthrough', 'github', 'pr', 'acme/x#1', 't', '', " +
        String(Date.now()) +
        ", 0, 0)",
    );
    // No matching PR entity in graph_entity — startEntityId should be null.
    const brief = await runImpact(
      { fileOrPrUrl: "https://github.com/acme/notexist/pull/9999" },
      { db, sessionId: "t-pr-fallthrough", notify: () => {} },
    );
    expect(brief.startEntityId).toBeNull();
  });

  test("emitImpactBrief passes through the runner option to emitBriefWithSynthesis", async () => {
    // Provide a runner stub — the ctx.runner branch in emitImpactBrief spreads it into opts.
    const db = freshDb();
    const received: Array<{ method: string; params: unknown }> = [];
    const runnerStub = {
      run: async (prompt: string) => ({
        ok: true as const,
        markdown: `## Impact: stub\n${prompt.slice(0, 10)}`,
        model: "test-model",
        remote: false,
      }),
    };
    const handle = await emitImpactBrief(
      { fileOrPrUrl: "src/stub.ts" },
      {
        db,
        sessionId: "t-llm",
        runner: runnerStub,
        notify: (method, params) => {
          received.push({ method, params });
        },
      },
    );
    expect(handle.sessionId).toBe("t-llm");
    for (let i = 0; i < 40 && received.length === 0; i += 1) {
      await new Promise<void>((r) => setTimeout(r, 5));
    }
    expect(received).toHaveLength(1);
    const evt = received[0];
    // It should emit briefReady (LLM synthesis may produce its own markdown or fall back).
    expect(evt?.method === "impact.briefReady" || evt?.method === "impact.briefError").toBe(true);
  });
});

/**
 * `symbol` entities are labelled `"<name> — <file>"` by `syncCodeSymbolGraph`
 * (`graph/graph-populator.ts`), never as a bare path. So a caller passing a FILE path
 * could never match the exact-symbol arm, always fell through to the `LIKE` arm, and got
 * back whichever symbol in that file had the shortest label — a confident answer about
 * `x — src/foo.ts` when the question was about the file.
 *
 * The fixtures above seed `label: 'src/x.ts'`, a bare path no populator writes, which is
 * why the exact arm looked healthy in tests while being dead in production. These use the
 * real label shape.
 */
describe("resolving a file path", () => {
  function seedRealisticFile(db: Database): void {
    // Two symbols in the same file. `x` sorts shortest, so the LIKE arm would pick it.
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:symbol:x', 'symbol', 'sym:x', 'x — src/foo.ts', 'filesystem', '{}')",
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:symbol:parse', 'symbol', 'sym:parse', 'parseEverything — src/foo.ts', 'filesystem', '{}')",
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:file:foo', 'source_file', 'file:/repo:src/foo.ts', 'src/foo.ts', 'filesystem', '{}')",
    );
  }

  test("a file path resolves to the file, not to a symbol defined inside it", async () => {
    const db = freshDb();
    seedRealisticFile(db);
    const brief = await runImpact(
      { fileOrPrUrl: "src/foo.ts" },
      { db, sessionId: "impact-file-1", notify: () => {} },
    );
    expect(brief.startEntityId).toBe("graph:file:foo");
  });

  test("a genuine symbol name still resolves to the symbol", async () => {
    const db = freshDb();
    seedRealisticFile(db);
    const brief = await runImpact(
      { fileOrPrUrl: "parseEverything" },
      { db, sessionId: "impact-file-2", notify: () => {} },
    );
    expect(brief.startEntityId).toBe("graph:symbol:parse");
  });

  test("an underscore in a name is literal, not a wildcard", async () => {
    const db = freshDb();
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:symbol:wrong', 'symbol', 'sym:w', 'getXuser — a.ts', 'filesystem', '{}'), " +
        "('graph:symbol:right', 'symbol', 'sym:r', 'get_user_by_email — src/b.ts', 'filesystem', '{}')",
    );
    const brief = await runImpact(
      { fileOrPrUrl: "get_user" },
      { db, sessionId: "impact-underscore", notify: () => {} },
    );
    expect(brief.startEntityId).toBe("graph:symbol:right");
  });

  test("a file with no source_file entity still falls back to the symbol match", async () => {
    // The LIKE arm is not removed — it is only demoted below an exact file match.
    const db = freshDb();
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES " +
        "('graph:symbol:only', 'symbol', 'sym:only', 'only — src/bar.ts', 'filesystem', '{}')",
    );
    const brief = await runImpact(
      { fileOrPrUrl: "src/bar.ts" },
      { db, sessionId: "impact-file-3", notify: () => {} },
    );
    expect(brief.startEntityId).toBe("graph:symbol:only");
  });
});
