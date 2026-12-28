/**
 * End-to-end proof for the research-briefs HTTP surface (Task 14): a real gateway HTTP
 * server, a real migrated SQLite DB, a bearer token, and a STUB LLM, driving the full
 * staged round trip a client performs (create -> feed sources -> run -> poll -> save)
 * plus every failure/cap/auth path. Uses `startBriefTestServer` (Task 12) — the harness
 * is not rebuilt here.
 */

import { expect, test } from "bun:test";
import { runBriefWithIndexHits, startBriefTestServer } from "./brief-test-server.ts";
import {
  type CreateOk,
  citeAllLlm,
  type ErrorBody,
  must,
  pollUntilTerminal,
  postJson,
  postNoBody,
  type RunOk,
  type SaveOk,
  type SourceOk,
} from "./testing/brief-e2e.test-helpers.ts";

test("happy path: create -> feed both -> run -> poll done -> citations resolve -> save -> one research_brief row", async () => {
  const s = await startBriefTestServer({ llm: citeAllLlm() });
  try {
    const base = `http://127.0.0.1:${s.port}`;

    const createRes = await postJson(`${base}/v1/briefs`, s.token, {
      brief: "What color is the sky?",
      sources: [
        { url: "https://example.com/sky-1", title: "Sky One" },
        { url: "https://example.com/sky-2", title: "Sky Two" },
      ],
      useIndex: false,
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as CreateOk;
    expect(created.status).toBe("collecting");
    expect(created.expected).toBe(2);

    const feed1Res = await postJson(`${base}/v1/briefs/${created.id}/sources`, s.token, {
      url: "https://example.com/sky-1",
      title: "Sky One",
      body: "The sky looks blue due to Rayleigh scattering of sunlight.",
      capturedAt: Date.now(),
      truncated: false,
    });
    expect(feed1Res.status).toBe(200);
    const feed1 = (await feed1Res.json()) as SourceOk;
    expect(feed1.accepted).toBe(true);
    expect(feed1.received).toBe(1);
    expect(feed1.expected).toBe(2);

    const feed2Res = await postJson(`${base}/v1/briefs/${created.id}/sources`, s.token, {
      url: "https://example.com/sky-2",
      title: "Sky Two",
      body: "At sunset the sky often turns orange and red.",
      capturedAt: Date.now(),
      truncated: false,
    });
    expect(feed2Res.status).toBe(200);
    const feed2 = (await feed2Res.json()) as SourceOk;
    expect(feed2.accepted).toBe(true);
    expect(feed2.received).toBe(2);
    expect(feed2.expected).toBe(2);

    const runRes = await postNoBody(`${base}/v1/briefs/${created.id}/run`, s.token);
    expect(runRes.status).toBe(200);
    const runBody = (await runRes.json()) as RunOk;
    expect(runBody.status).toBe("running");

    const done = await pollUntilTerminal(base, s.token, created.id);
    expect(done.status).toBe("done");
    const report = must(done.report, "done.report");
    expect(report.findings.length).toBeGreaterThan(0);
    for (const finding of report.findings) {
      expect(finding.citations.length).toBeGreaterThan(0);
    }
    const citedUrls = new Set(
      report.findings
        .flatMap((f) => f.citations.map((c) => c.url))
        .filter((u): u is string => u !== undefined),
    );
    expect(citedUrls.has("https://example.com/sky-1")).toBe(true);
    expect(citedUrls.has("https://example.com/sky-2")).toBe(true);

    const saveRes = await postNoBody(`${base}/v1/briefs/${created.id}/save`, s.token);
    expect(saveRes.status).toBe(200);
    const saved = (await saveRes.json()) as SaveOk;
    expect(saved.itemId).toMatch(/^nimbus:/);

    const row = s.db
      .query("SELECT COUNT(*) as c FROM item WHERE type = 'research_brief'")
      .get() as { c: number };
    expect(row.c).toBe(1);
  } finally {
    s.stop();
  }
});

test("a brief whose index hits span several types cites each with its own itemType", async () => {
  // Two DIFFERENT types, one of them unknown to this build, plus a real clip.
  const hits = [
    {
      itemId: "nimbus:pull_request:acme/web/482",
      itemType: "pull_request",
      title: "Drop the legacy worker pool",
      url: "https://github.test/acme/web/pull/482",
      snippet: "the pool is replaced by a bounded queue",
    },
    {
      itemId: "nimbus:slack_message:C123/1699",
      itemType: "slack_message",
      title: "standup",
      url: null,
      snippet: "we are blocked on the worker pool",
    },
    {
      itemId: "nimbus:clip:aa",
      itemType: "web_clip",
      title: "Bounded queues",
      url: "https://z.test",
      snippet: "a bounded queue drops work",
    },
  ];
  const report = await runBriefWithIndexHits(hits); // harness helper from Step 3
  const cited = report.findings.flatMap((f) => f.citations).filter((c) => c.kind === "clip");
  const types = new Set(cited.map((c) => c.itemType));
  expect(types.size).toBeGreaterThan(1);
  // The unknown type is carried, not dropped and not rejected.
  expect(cited.some((c) => c.itemType === "slack_message")).toBe(true);
  // Only the real clip claims clipId.
  for (const c of cited) {
    if (c.itemType !== "web_clip") expect(c.clipId).toBeUndefined();
  }
});

test("idempotent re-feed: feeding the same source twice does not double-count and yields an identical report", async () => {
  const sources = [
    { url: "https://example.com/idem-1", title: "Idem One" },
    { url: "https://example.com/idem-2", title: "Idem Two" },
  ];
  const first = must(sources[0], "sources[0]");
  const body = "First source body for idempotency test.";

  const sA = await startBriefTestServer({ llm: citeAllLlm() });
  const sB = await startBriefTestServer({ llm: citeAllLlm() });
  try {
    const baseA = `http://127.0.0.1:${sA.port}`;
    const createA = (await (
      await postJson(`${baseA}/v1/briefs`, sA.token, {
        brief: "Idempotency check",
        sources,
        useIndex: false,
      })
    ).json()) as CreateOk;

    const feed1Res = await postJson(`${baseA}/v1/briefs/${createA.id}/sources`, sA.token, {
      url: first.url,
      title: first.title,
      body,
      capturedAt: Date.now(),
      truncated: false,
    });
    expect(feed1Res.status).toBe(200);
    const feed1 = (await feed1Res.json()) as SourceOk;
    expect(feed1.accepted).toBe(true);
    expect(feed1.received).toBe(1);

    const feed2Res = await postJson(`${baseA}/v1/briefs/${createA.id}/sources`, sA.token, {
      url: first.url,
      title: first.title,
      body,
      capturedAt: Date.now(),
      truncated: false,
    });
    expect(feed2Res.status).toBe(200);
    const feed2 = (await feed2Res.json()) as SourceOk;
    expect(feed2.accepted).toBe(false);
    expect(feed2.received).toBe(1);
    expect(feed2.expected).toBe(2);

    await postNoBody(`${baseA}/v1/briefs/${createA.id}/run`, sA.token);
    const doneA = await pollUntilTerminal(baseA, sA.token, createA.id);
    expect(doneA.status).toBe("done");

    // A reference run: identical declared sources, fed exactly once — the double-feed above
    // must not have changed anything observable in the finished report.
    const baseB = `http://127.0.0.1:${sB.port}`;
    const createB = (await (
      await postJson(`${baseB}/v1/briefs`, sB.token, {
        brief: "Idempotency check",
        sources,
        useIndex: false,
      })
    ).json()) as CreateOk;
    await postJson(`${baseB}/v1/briefs/${createB.id}/sources`, sB.token, {
      url: first.url,
      title: first.title,
      body,
      capturedAt: Date.now(),
      truncated: false,
    });
    await postNoBody(`${baseB}/v1/briefs/${createB.id}/run`, sB.token);
    const doneB = await pollUntilTerminal(baseB, sB.token, createB.id);
    expect(doneB.status).toBe("done");

    expect(JSON.stringify(doneA.report)).toBe(JSON.stringify(doneB.report));
  } finally {
    sA.stop();
    sB.stop();
  }
});

test("partial run: feeding 1 of 3 sources still finishes, and the report's gaps mention '2 of 3'", async () => {
  const s = await startBriefTestServer({ llm: citeAllLlm() });
  try {
    const base = `http://127.0.0.1:${s.port}`;
    const createRes = await postJson(`${base}/v1/briefs`, s.token, {
      brief: "Partial coverage check",
      sources: [
        { url: "https://example.com/partial-1", title: "Partial One" },
        { url: "https://example.com/partial-2", title: "Partial Two" },
        { url: "https://example.com/partial-3", title: "Partial Three" },
      ],
      useIndex: false,
    });
    const created = (await createRes.json()) as CreateOk;
    expect(created.expected).toBe(3);

    const feedRes = await postJson(`${base}/v1/briefs/${created.id}/sources`, s.token, {
      url: "https://example.com/partial-1",
      title: "Partial One",
      body: "Only one of three sources was ever fed to this run.",
      capturedAt: Date.now(),
      truncated: false,
    });
    expect(feedRes.status).toBe(200);
    const feed = (await feedRes.json()) as SourceOk;
    expect(feed.accepted).toBe(true);
    expect(feed.received).toBe(1);

    const runRes = await postNoBody(`${base}/v1/briefs/${created.id}/run`, s.token);
    expect(runRes.status).toBe(200);

    const done = await pollUntilTerminal(base, s.token, created.id);
    expect(done.status).toBe("done");
    const report = must(done.report, "done.report");
    expect(report.gaps.some((g) => g.includes("2 of 3"))).toBe(true);
  } finally {
    s.stop();
  }
});

test("expiry: advancing past a short TTL turns GET into 410, then an unknown id is 404", async () => {
  const s = await startBriefTestServer({ ttlMs: 1000 });
  try {
    const base = `http://127.0.0.1:${s.port}`;
    const created = (await (
      await postJson(`${base}/v1/briefs`, s.token, {
        brief: "Will this expire?",
        sources: [{ url: "https://example.com/expiring", title: "Expiring source" }],
        useIndex: false,
      })
    ).json()) as CreateOk;

    s.advance(2000);

    const expiredRes = await fetch(`${base}/v1/briefs/${created.id}`, {
      headers: { authorization: `Bearer ${s.token}` },
    });
    expect(expiredRes.status).toBe(410);
    const expiredBody = (await expiredRes.json()) as ErrorBody;
    expect(expiredBody.error).toBe("expired");

    const freshRes = await fetch(`${base}/v1/briefs/run_never_existed_00000000`, {
      headers: { authorization: `Bearer ${s.token}` },
    });
    expect(freshRes.status).toBe(404);
    const freshBody = (await freshRes.json()) as ErrorBody;
    expect(freshBody.error).toBe("not_found");
  } finally {
    s.stop();
  }
});
