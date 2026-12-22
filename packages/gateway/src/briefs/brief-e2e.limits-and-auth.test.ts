import { expect, test } from "bun:test";
import { MAX_RUN_BYTES, MAX_SOURCE_BYTES, MAX_SOURCES_PER_RUN } from "./brief-constants.ts";
import type { BriefSynthesizerLlm } from "./brief-synthesis.ts";
import { startBriefTestServer } from "./brief-test-server.ts";
import {
  type CreateOk,
  citeAllLlm,
  type ErrorBody,
  type GetOk,
  must,
  pollUntilTerminal,
  postJson,
  postNoBody,
  type RunOk,
  type SaveOk,
  type SourceOk,
} from "./testing/brief-e2e.test-helpers.ts";

/** Cites nothing, regardless of prompt content — used by the leak-check test. */
function noCiteLlm(): BriefSynthesizerLlm {
  return {
    generateJson: async () =>
      Promise.resolve({
        text: JSON.stringify({
          summary: "No source was cited.",
          findings: [],
          conflicts: [],
          gaps: [],
        }),
        model: "stub-no-cite",
        remote: false,
      }),
  };
}

test("auth: every one of the five routes returns 401 with no Authorization header at all", async () => {
  const s = await startBriefTestServer({ llm: citeAllLlm() });
  try {
    const base = `http://127.0.0.1:${s.port}`;

    // POST /v1/briefs — no header.
    const createRes = await fetch(`${base}/v1/briefs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        brief: "x",
        sources: [{ url: "https://example.com/a", title: "A" }],
        useIndex: false,
      }),
    });
    expect(createRes.status).toBe(401);

    // A real, authenticated run so the remaining four routes hit a genuine id — proving the
    // 401 fires on the auth check itself, never as a side effect of an unknown/expired id.
    const created = (await (
      await postJson(`${base}/v1/briefs`, s.token, {
        brief: "Auth check",
        sources: [{ url: "https://example.com/auth-1", title: "Auth One" }],
        useIndex: false,
      })
    ).json()) as CreateOk;

    // POST /v1/briefs/{id}/sources — no header.
    const sourceRes = await fetch(`${base}/v1/briefs/${created.id}/sources`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: "https://example.com/auth-1",
        title: "Auth One",
        body: "body text",
        capturedAt: Date.now(),
        truncated: false,
      }),
    });
    expect(sourceRes.status).toBe(401);

    // POST /v1/briefs/{id}/run — no header.
    const runRes = await fetch(`${base}/v1/briefs/${created.id}/run`, { method: "POST" });
    expect(runRes.status).toBe(401);

    // POST /v1/briefs/{id}/save — no header.
    const saveRes = await fetch(`${base}/v1/briefs/${created.id}/save`, { method: "POST" });
    expect(saveRes.status).toBe(401);

    // GET /v1/briefs/{id} — no header.
    const getRes = await fetch(`${base}/v1/briefs/${created.id}`);
    expect(getRes.status).toBe(401);
  } finally {
    s.stop();
  }
});

test("body cap: a source body over 1 MiB is rejected with 413 payload_too_large", async () => {
  const s = await startBriefTestServer({ llm: citeAllLlm() });
  try {
    const base = `http://127.0.0.1:${s.port}`;
    const created = (await (
      await postJson(`${base}/v1/briefs`, s.token, {
        brief: "Body cap check",
        sources: [{ url: "https://example.com/oversized", title: "Oversized" }],
        useIndex: false,
      })
    ).json()) as CreateOk;

    const oversized = "x".repeat(1024 * 1024 + 10);
    const res = await postJson(`${base}/v1/briefs/${created.id}/sources`, s.token, {
      url: "https://example.com/oversized",
      title: "Oversized",
      body: oversized,
      capturedAt: Date.now(),
      truncated: false,
    });
    expect(res.status).toBe(413);
    const body = (await res.json()) as ErrorBody;
    expect(body.error).toBe("payload_too_large");
  } finally {
    s.stop();
  }
});

test("run_capacity is distinguishable from source_too_large over the wire, and a saturating sweep still yields a partial report", async () => {
  const s = await startBriefTestServer({ llm: citeAllLlm() });
  try {
    const base = `http://127.0.0.1:${s.port}`;
    const sources = Array.from({ length: MAX_SOURCES_PER_RUN }, (_, i) => ({
      url: `https://example.com/cap-${i + 1}`,
      title: `Cap ${i + 1}`,
    }));
    const created = (await (
      await postJson(`${base}/v1/briefs`, s.token, {
        brief: "Capacity sweep",
        sources,
        useIndex: false,
      })
    ).json()) as CreateOk;
    expect(created.expected).toBe(MAX_SOURCES_PER_RUN);

    async function feed(index: number, bytes: number): Promise<Response> {
      const src = must(sources[index], `sources[${index}]`);
      return postJson(`${base}/v1/briefs/${created.id}/sources`, s.token, {
        url: src.url,
        title: src.title,
        body: "y".repeat(bytes),
        capturedAt: Date.now(),
        truncated: false,
      });
    }

    // Source 1 (index 0): deliberately over the PER-SOURCE cap but under the 1 MiB HTTP body
    // cap — a controller-level rejection, distinct from case 6's HTTP-level 413.
    const tooLargeRes = await feed(0, MAX_SOURCE_BYTES + 1);
    expect(tooLargeRes.status).toBe(413);
    const tooLargeBody = (await tooLargeRes.json()) as ErrorBody;
    expect(tooLargeBody.error).toBe("payload_too_large");
    expect(tooLargeBody.detail).toBe("source_too_large");

    // MAX_RUN_BYTES is an exact multiple of MAX_SOURCE_BYTES (4 MiB / 256 KiB = 16). The
    // per-source accounting also counts title + url (see brief-run-store.ts addSource), so
    // leave headroom below the per-source cap for those — 64 bytes comfortably covers the
    // longest `title`/`url` pair used in this run (well under 64 bytes combined).
    const NEAR_CAP_BODY_BYTES = MAX_SOURCE_BYTES - 64;
    const acceptedCount = Math.floor(MAX_RUN_BYTES / MAX_SOURCE_BYTES);
    for (let i = 1; i <= acceptedCount; i++) {
      const res = await feed(i, NEAR_CAP_BODY_BYTES);
      expect(res.status).toBe(200);
      const body = (await res.json()) as SourceOk;
      expect(body.accepted).toBe(true);
    }

    // The next feed pushes the run over its byte budget — capacity, not size.
    const capacityIndex = acceptedCount + 1;
    const capacityRes = await feed(capacityIndex, NEAR_CAP_BODY_BYTES);
    expect(capacityRes.status).toBe(413);
    const capacityBody = (await capacityRes.json()) as ErrorBody;
    expect(capacityBody.error).toBe("payload_too_large");
    expect(capacityBody.detail).toBe("run_capacity");

    // Every remaining declared source (index > capacityIndex) is never even attempted.

    const runRes = await postNoBody(`${base}/v1/briefs/${created.id}/run`, s.token);
    expect(runRes.status).toBe(200);
    const done = await pollUntilTerminal(base, s.token, created.id);
    expect(done.status).toBe("done");
    const report = must(done.report, "done.report");
    const missing = MAX_SOURCES_PER_RUN - acceptedCount;
    expect(report.gaps.some((g) => g.includes(`${missing} of ${MAX_SOURCES_PER_RUN}`))).toBe(true);
  } finally {
    s.stop();
  }
});

test("concurrency: a 4th run while 3 are active returns 503 briefs_busy with no Retry-After", async () => {
  const s = await startBriefTestServer({ llm: citeAllLlm() });
  try {
    const base = `http://127.0.0.1:${s.port}`;
    for (let i = 0; i < 3; i++) {
      const res = await postJson(`${base}/v1/briefs`, s.token, {
        brief: `Concurrent run ${i}`,
        sources: [{ url: `https://example.com/concurrent-${i}`, title: `Concurrent ${i}` }],
        useIndex: false,
      });
      expect(res.status).toBe(200);
    }

    const busyRes = await postJson(`${base}/v1/briefs`, s.token, {
      brief: "One too many",
      sources: [{ url: "https://example.com/concurrent-overflow", title: "Overflow" }],
      useIndex: false,
    });
    expect(busyRes.status).toBe(503);
    const busyBody = (await busyRes.json()) as ErrorBody;
    expect(busyBody.error).toBe("briefs_busy");
    expect(busyRes.headers.get("Retry-After")).toBeNull();
  } finally {
    s.stop();
  }
});

test("disabled seam: without the briefs surface wired, POST /v1/briefs is 404 briefs_disabled with the hint", async () => {
  const s = await startBriefTestServer({ enabled: false });
  try {
    const res = await fetch(`http://127.0.0.1:${s.port}/v1/briefs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        brief: "x",
        sources: [{ url: "https://example.com/x", title: "x" }],
        useIndex: false,
      }),
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as ErrorBody;
    expect(body.error).toBe("briefs_disabled");
    expect(body.hint).toBe("research briefs disabled — enable [briefs] in nimbus.toml");
  } finally {
    s.stop();
  }
});

test("leak check: the bearer token, the fed source body, and its URL never appear in any response or audit row", async () => {
  const s = await startBriefTestServer({ llm: noCiteLlm() });
  try {
    const base = `http://127.0.0.1:${s.port}`;
    const SENTINEL_BODY = "SENTINEL_BODY_TEXT_4d8e1a55_must_never_leave_this_gateway";
    const SENTINEL_URL_TOKEN = "SENTINEL_URL_9f2a7c31";
    const sentinelUrl = `https://leak-check.example.com/${SENTINEL_URL_TOKEN}`;
    const bodies: string[] = [];

    async function captureJson<T>(res: Response, expectedStatus: number): Promise<T> {
      const text = await res.text();
      bodies.push(text);
      expect(res.status).toBe(expectedStatus);
      return JSON.parse(text) as T;
    }

    const created = await captureJson<CreateOk>(
      await postJson(`${base}/v1/briefs`, s.token, {
        brief: "Leak check",
        sources: [{ url: sentinelUrl, title: "Sentinel Source" }],
        useIndex: false,
      }),
      200,
    );

    await captureJson<SourceOk>(
      await postJson(`${base}/v1/briefs/${created.id}/sources`, s.token, {
        url: sentinelUrl,
        title: "Sentinel Source",
        body: SENTINEL_BODY,
        capturedAt: Date.now(),
        truncated: false,
      }),
      200,
    );

    // An unauthorized attempt on the same run — generates a rejection audit row too, proving
    // that even the audit-on-rejection path never smuggles request content into the log.
    await captureJson<ErrorBody>(
      await fetch(`${base}/v1/briefs/${created.id}/run`, { method: "POST" }),
      401,
    );

    await captureJson<RunOk>(await postNoBody(`${base}/v1/briefs/${created.id}/run`, s.token), 200);

    // This loop cannot use `pollBriefUntilTerminal`: the assertion below inspects EVERY response
    // body this test saw, so each poll's raw text has to go through `captureJson` into `bodies`.
    // The budget is wall-clock for the same reason the shared helper's is — see
    // `poll-until-terminal.ts`. This test is the one that hit the 60 s harness timeout inside
    // its old 200-iteration budget on a slow Windows runner.
    let done: GetOk | undefined;
    const pollDeadline = Date.now() + 20_000;
    while (done === undefined && Date.now() < pollDeadline) {
      const body = await captureJson<GetOk>(
        await fetch(`${base}/v1/briefs/${created.id}`, {
          headers: { authorization: `Bearer ${s.token}` },
        }),
        200,
      );
      if (body.status === "done" || body.status === "failed") {
        done = body;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    const finished = must(done, "a terminal GET body within the 20 s poll budget");
    expect(finished.status).toBe("done");
    // The stub deliberately cites nothing, so the report legitimately carries zero citations —
    // there is no legitimate path for the fed URL to appear in the report either.
    expect(finished.report?.findings.length ?? 0).toBe(0);

    await captureJson<SaveOk>(
      await postNoBody(`${base}/v1/briefs/${created.id}/save`, s.token),
      200,
    );

    for (const text of bodies) {
      expect(text).not.toContain(s.token);
      expect(text).not.toContain(SENTINEL_BODY);
      expect(text).not.toContain(SENTINEL_URL_TOKEN);
    }

    const auditRows = s.db.query("SELECT action_json FROM audit_log").all() as {
      action_json: string;
    }[];
    // Not vacuous: the unauthorized /run attempt above wrote at least one rejection row.
    expect(auditRows.length).toBeGreaterThan(0);
    for (const row of auditRows) {
      expect(row.action_json.includes(s.token)).toBe(false);
      expect(row.action_json.includes(SENTINEL_BODY)).toBe(false);
      expect(row.action_json.includes(SENTINEL_URL_TOKEN)).toBe(false);
    }
  } finally {
    s.stop();
  }
});
