import { describe, expect, test } from "bun:test";
import { DEFAULT_RUN_TTL_MS, MAX_RUN_BYTES, MAX_SOURCE_BYTES } from "./brief-constants.ts";
import { created, fixture } from "./testing/brief-run-store.test-helpers.ts";

describe("source bodies on expiry", () => {
  // "Source text is ephemeral" is structural only if EVERY TTL path drops the bodies, not just
  // the terminal transitions: a collecting run abandoned mid-feed never reaches finish()/fail().
  const SOURCE = {
    url: "https://a.test/1",
    title: "A",
    body: "private page text",
    capturedAt: 1,
    truncated: false,
  };

  test("the lazy get() path drops an expired run's source bodies", () => {
    const { c, advance } = fixture();
    const run = created(c);
    c.addSource(run, SOURCE);
    expect(run.sources.size).toBe(1);
    advance(DEFAULT_RUN_TTL_MS + 1);
    expect(c.get(run.id)).toBeNull();
    expect(run.sources.size).toBe(0);
  });

  test("the sweep drops an expired run's source bodies with nobody polling it", () => {
    const { c, advance } = fixture();
    const run = created(c);
    c.addSource(run, SOURCE);
    advance(DEFAULT_RUN_TTL_MS + 1);
    // activeCount() sweeps; the run itself is never read again.
    expect(c.activeCount()).toBe(0);
    expect(run.sources.size).toBe(0);
    expect(c.wasKnown(run.id)).toBe(true);
  });
});

describe("addSource", () => {
  test("accepts a declared source and increments received", () => {
    const { c } = fixture();
    const run = created(c);
    const out = c.addSource(run, {
      url: "https://a.test/1",
      title: "A",
      body: "text",
      capturedAt: 1,
      truncated: false,
    });
    expect(out).toEqual({ accepted: true, received: 1 });
  });

  test("a re-feed is accepted:false with received unchanged", () => {
    const { c } = fixture();
    const run = created(c);
    const s = {
      url: "https://a.test/1",
      title: "A",
      body: "text",
      capturedAt: 1,
      truncated: false,
    };
    c.addSource(run, s);
    expect(c.addSource(run, s)).toEqual({ accepted: false, received: 1 });
    expect(run.sources.size).toBe(1);
  });

  test("a tracking-param variant matches the declared canonical URL", () => {
    const { c } = fixture();
    const run = created(c);
    const out = c.addSource(run, {
      url: "https://a.test/1?utm_source=news",
      title: "A",
      body: "t",
      capturedAt: 1,
      truncated: false,
    });
    expect(out).toEqual({ accepted: true, received: 1 });
  });

  test("rejects an undeclared URL", () => {
    const { c } = fixture();
    const run = created(c);
    const out = c.addSource(run, {
      url: "https://z.test/9",
      title: "Z",
      body: "t",
      capturedAt: 1,
      truncated: false,
    });
    expect(out).toEqual({ error: "undeclared" });
  });

  test("rejects a body over MAX_SOURCE_BYTES", () => {
    const { c } = fixture();
    const run = created(c);
    const out = c.addSource(run, {
      url: "https://a.test/1",
      title: "A",
      body: "x".repeat(MAX_SOURCE_BYTES + 1),
      capturedAt: 1,
      truncated: false,
    });
    expect(out).toEqual({ error: "source_too_large" });
  });

  test("measures UTF-8 bytes, not code units", () => {
    const { c } = fixture();
    const run = created(c);
    // 100_000 CJK chars: String.length 100_000, encoded ~300 KB — over the 256 KB cap.
    const body = "漢".repeat(100_000);
    expect(body.length).toBeLessThan(MAX_SOURCE_BYTES);
    expect(
      c.addSource(run, {
        url: "https://a.test/1",
        title: "A",
        body,
        capturedAt: 1,
        truncated: false,
      }),
    ).toEqual({ error: "source_too_large" });
  });

  test("rejects a source with a small body but an oversized title", () => {
    const { c } = fixture();
    const run = created(c);
    const out = c.addSource(run, {
      url: "https://a.test/1",
      title: "x".repeat(MAX_SOURCE_BYTES + 1),
      body: "x",
      capturedAt: 1,
      truncated: false,
    });
    expect(out).toEqual({ error: "source_too_large" });
  });

  test("titles count toward the run byte budget, not just bodies", () => {
    const { c } = fixture();
    const many = Array.from({ length: 20 }, (_, i) => ({
      url: `https://a.test/${i}`,
      title: `T${i}`,
    }));
    const run = created(c, many);
    // Just under MAX_SOURCE_BYTES on its own (with headroom for the tiny body + url), so
    // each source passes the per-source cap but 16+ of them blow the 4 MB run budget.
    const title = "x".repeat(MAX_SOURCE_BYTES - 64);
    let sawCapacity = false;
    for (let i = 0; i < 20; i++) {
      const out = c.addSource(run, {
        url: `https://a.test/${i}`,
        title,
        body: "x",
        capturedAt: 1,
        truncated: false,
      });
      if ("error" in out && out.error === "run_capacity") {
        sawCapacity = true;
        break;
      }
    }
    expect(sawCapacity).toBe(true);
    expect(run.bytesHeld).toBeLessThanOrEqual(MAX_RUN_BYTES);
  });

  test("rejects once the run byte budget is exhausted", () => {
    const { c } = fixture();
    const many = Array.from({ length: 20 }, (_, i) => ({
      url: `https://a.test/${i}`,
      title: `T${i}`,
    }));
    const run = created(c, many);
    // Leave headroom below MAX_SOURCE_BYTES for the title + url, which now count too
    // (see brief-run-store.ts addSource).
    const body = "x".repeat(MAX_SOURCE_BYTES - 64);
    let sawCapacity = false;
    for (let i = 0; i < 20; i++) {
      const out = c.addSource(run, {
        url: `https://a.test/${i}`,
        title: `T${i}`,
        body,
        capturedAt: 1,
        truncated: false,
      });
      if ("error" in out && out.error === "run_capacity") {
        sawCapacity = true;
        break;
      }
    }
    expect(sawCapacity).toBe(true);
    expect(run.bytesHeld).toBeLessThanOrEqual(MAX_RUN_BYTES);
  });

  test("NFC-normalizes the stored body so quote offsets stay valid", () => {
    const { c } = fixture();
    const run = created(c);
    c.addSource(run, {
      url: "https://a.test/1",
      title: "A",
      body: "école",
      capturedAt: 1,
      truncated: false,
    });
    expect(run.sources.get("https://a.test/1")?.body).toBe("école");
  });
});
