import { afterEach, describe, expect, spyOn, test } from "bun:test";

import type { PdfHostEntry } from "../../config/clips-toml.ts";
import {
  closeHarnessDbs,
  destinations,
  harness,
  PDF,
  pdf,
  type Reply,
  redirect,
  statuses,
} from "./pdf-fetch.test-helpers.ts";
import { fetchPdf, type PdfFetchDeps } from "./pdf-fetch.ts";

afterEach(closeHarnessDbs);

describe("fetchPdf: hop order and ledger", () => {
  test("one row is appended BEFORE each fetch and a redirect target is ledgered", async () => {
    const h = harness({
      routes: {
        "https://pub.example/a.pdf": redirect("https://cdn.example/a.pdf"),
        "https://cdn.example/a.pdf": pdf(),
      },
    });
    const res = await fetchPdf("https://pub.example/a.pdf", h.deps);
    expect(res.ok).toBe(true);
    if (res.ok) expect(new TextDecoder().decode(res.bytes)).toBe(PDF);
    expect(h.events).toEqual(["row:1:pub.example", "fetch:1", "row:2:cdn.example", "fetch:2"]);
    expect(statuses(h)).toEqual(["authorized", "authorized"]);
    expect(h.lookups).toEqual(["pub.example", "cdn.example"]);
  });

  test("every row is clip_fetch, labelled with deps.label, with a fixed-shape summary", async () => {
    const h = harness({
      routes: {
        "https://pub.example/a.pdf?token=secret": redirect("https://cdn.example:443/a.pdf"),
        "https://cdn.example/a.pdf": pdf(),
      },
    });
    await fetchPdf("https://pub.example/a.pdf?token=secret", h.deps);
    const rows = h.rows();
    expect(rows.map((r) => r.source_type)).toEqual(["clip_fetch", "clip_fetch"]);
    expect(rows.map((r) => r.source_id)).toEqual(["laptop", "laptop"]);
    expect(rows.map((r) => r.method)).toEqual(["clip.pdf.fetch", "clip.pdf.fetch"]);
    expect(rows.map((r) => JSON.parse(r.payload_summary).summary)).toEqual([
      "hop 1 public",
      "hop 2 public",
    ]);
    expect(rows.map((r) => r.destination)).toEqual(["pub.example", "cdn.example"]);
    expect(JSON.stringify(rows)).not.toContain("secret");
  });

  test("public start -> listed private host: blocked row, no 2nd fetch, and NO host", async () => {
    const h = harness({
      hosts: [{ host: "wiki.corp.example" }],
      dns: { "wiki.corp.example": ["10.0.0.5"] },
      routes: { "https://pub.example/a.pdf": redirect("https://wiki.corp.example/x.pdf") },
    });
    const res = await fetchPdf("https://pub.example/a.pdf", h.deps);
    expect(res).toEqual({ ok: false, error: "host_not_allowed" });
    expect(destinations(h)).toEqual(["pub.example", "wiki.corp.example"]);
    expect(statuses(h)).toEqual(["authorized", "blocked"]);
    expect(h.events).toEqual(["row:1:pub.example", "fetch:1"]);
  });

  test("a refusal on the requested URL's own host carries it, with exactly one blocked row", async () => {
    const h = harness({ routes: {} });
    expect(await fetchPdf("http://pub.example/a.pdf", h.deps)).toEqual({
      ok: false,
      error: "host_not_allowed",
      host: "pub.example",
    });
    expect(statuses(h)).toEqual(["blocked"]);
    expect(destinations(h)).toEqual(["pub.example"]);
    expect(h.lookups).toEqual([]);
    expect(h.inits).toEqual([]);
  });

  test("a hop-1 address refusal carries the host; an IPv6 literal's host is unbracketed", async () => {
    const h = harness({ dns: { "intra.example": ["10.0.0.1"] }, routes: {} });
    expect(await fetchPdf("https://intra.example/a.pdf", h.deps)).toEqual({
      ok: false,
      error: "host_not_allowed",
      host: "intra.example",
    });
    expect(await fetchPdf("https://[::ffff:127.0.0.1]/a.pdf", h.deps)).toEqual({
      ok: false,
      error: "host_not_allowed",
      host: "::ffff:7f00:1",
    });
    expect(statuses(h)).toEqual(["blocked", "blocked"]);
    expect(destinations(h)).toEqual(["intra.example", "[::ffff:7f00:1]"]);
    expect(h.lookups).toEqual(["intra.example"]);
  });

  test("a hop-1 trailing-dot host is refused with a blocked row and the host as written", async () => {
    const h = harness({ hosts: [{ host: "pub.example" }], routes: {} });
    expect(await fetchPdf("https://pub.example./a.pdf", h.deps)).toEqual({
      ok: false,
      error: "host_not_allowed",
      host: "pub.example.",
    });
    expect(statuses(h)).toEqual(["blocked"]);
  });

  test.each(["file:///etc/passwd", "mailto:a@b.example", "data:application/pdf,x"])(
    "a host-less hop-1 refusal (%p) carries no host key",
    async (raw) => {
      const h = harness({ routes: {} });
      const res = await fetchPdf(raw, h.deps);
      expect(res).toEqual({ ok: false, error: "host_not_allowed" });
      expect("host" in res).toBe(false);
      expect(statuses(h)).toEqual(["blocked"]);
    },
  );
});

describe("fetchPdf: listed hosts", () => {
  const hosts: readonly PdfHostEntry[] = [
    { host: "wiki.corp.example", port: 8443 },
    { host: "docs.intranet.example" },
    { host: "loop.corp.example" },
  ];

  test("listed start -> listed host is allowed, over http, on private addresses", async () => {
    const h = harness({
      hosts,
      dns: { "wiki.corp.example": ["10.0.0.5"], "docs.intranet.example": ["fd00::12"] },
      routes: {
        "http://wiki.corp.example:8443/a.pdf": redirect("http://docs.intranet.example/b.pdf"),
        "http://docs.intranet.example/b.pdf": pdf(),
      },
    });
    const res = await fetchPdf("http://wiki.corp.example:8443/a.pdf", h.deps);
    expect(res.ok).toBe(true);
    expect(destinations(h)).toEqual(["wiki.corp.example:8443", "docs.intranet.example"]);
    expect(h.rows().map((r) => JSON.parse(r.payload_summary).summary)).toEqual([
      "hop 1 listed",
      "hop 2 listed",
    ]);
  });

  test("a listed name resolving to 127.0.0.1 is refused", async () => {
    const h = harness({ hosts, dns: { "loop.corp.example": ["127.0.0.1"] }, routes: {} });
    expect(await fetchPdf("https://loop.corp.example/a.pdf", h.deps)).toEqual({
      ok: false,
      error: "host_not_allowed",
      host: "loop.corp.example",
    });
    expect(statuses(h)).toEqual(["blocked"]);
  });

  test("a listed host on a port its entry does not name is refused", async () => {
    const h = harness({ hosts, routes: {} });
    expect(await fetchPdf("http://docs.intranet.example:8080/a.pdf", h.deps)).toEqual({
      ok: false,
      error: "host_not_allowed",
      host: "docs.intranet.example",
    });
  });
});

describe("fetchPdf: redirect targets", () => {
  test("https -> http downgrade to an unlisted host is refused without a host", async () => {
    const h = harness({
      routes: { "https://pub.example/a.pdf": redirect("http://cdn.example/a.pdf") },
    });
    expect(await fetchPdf("https://pub.example/a.pdf", h.deps)).toEqual({
      ok: false,
      error: "host_not_allowed",
    });
    expect(statuses(h)).toEqual(["authorized", "blocked"]);
    expect(destinations(h)).toEqual(["pub.example", "cdn.example"]);
  });

  test("a relative Location resolves against the current URL", async () => {
    const h = harness({
      routes: {
        "https://pub.example/dir/a.pdf": redirect("/next"),
        "https://pub.example/next": pdf(),
      },
    });
    expect((await fetchPdf("https://pub.example/dir/a.pdf", h.deps)).ok).toBe(true);
    expect(destinations(h)).toEqual(["pub.example", "pub.example"]);
  });

  test("a protocol-relative Location to a private literal is refused without a lookup", async () => {
    const h = harness({ routes: { "https://pub.example/a.pdf": redirect("//10.0.0.5/x") } });
    expect(await fetchPdf("https://pub.example/a.pdf", h.deps)).toEqual({
      ok: false,
      error: "host_not_allowed",
    });
    expect(destinations(h)).toEqual(["pub.example", "10.0.0.5"]);
    expect(statuses(h)).toEqual(["authorized", "blocked"]);
    expect(h.lookups).toEqual(["pub.example"]);
  });

  test("a mapped-IPv6 loopback Location is refused", async () => {
    const h = harness({
      routes: { "https://pub.example/a.pdf": redirect("https://[::ffff:127.0.0.1]/") },
    });
    expect(await fetchPdf("https://pub.example/a.pdf", h.deps)).toEqual({
      ok: false,
      error: "host_not_allowed",
    });
    expect(destinations(h)).toEqual(["pub.example", "[::ffff:7f00:1]"]);
    expect(statuses(h)).toEqual(["authorized", "blocked"]);
  });

  test("userinfo in a Location is host_not_allowed with a blocked row", async () => {
    const h = harness({
      routes: { "https://pub.example/a.pdf": redirect("https://u:p@cdn.example/a.pdf") },
    });
    expect(await fetchPdf("https://pub.example/a.pdf", h.deps)).toEqual({
      ok: false,
      error: "host_not_allowed",
    });
    expect(destinations(h)).toEqual(["pub.example", "cdn.example"]);
    expect(statuses(h)).toEqual(["authorized", "blocked"]);
    expect(JSON.stringify(h.rows())).not.toContain("u:p");
  });

  test("a non-http Location is refused with a blocked row", async () => {
    const h = harness({
      routes: { "https://pub.example/a.pdf": redirect("file:///etc/passwd") },
    });
    expect(await fetchPdf("https://pub.example/a.pdf", h.deps)).toEqual({
      ok: false,
      error: "host_not_allowed",
    });
    expect(statuses(h)).toEqual(["authorized", "blocked"]);
    expect(destinations(h)).toEqual(["pub.example", "file:"]);
  });

  test("an unparseable Location is fetch_failed with no row for it", async () => {
    const h = harness({ routes: { "https://pub.example/a.pdf": redirect("https://[") } });
    expect(await fetchPdf("https://pub.example/a.pdf", h.deps)).toEqual({
      ok: false,
      error: "fetch_failed",
    });
    expect(statuses(h)).toEqual(["authorized"]);
  });

  test.each(["", "   "])(
    "an empty Location %p is fetch_failed, not a re-request of the same URL",
    async (loc) => {
      const h = harness({ routes: { "https://pub.example/a.pdf": redirect(loc) } });
      expect(await fetchPdf("https://pub.example/a.pdf", h.deps)).toEqual({
        ok: false,
        error: "fetch_failed",
      });
      expect(statuses(h)).toEqual(["authorized"]);
      expect(h.inits).toHaveLength(1);
    },
  );

  test("a 3xx without Location is fetch_failed", async () => {
    const h = harness({ routes: { "https://pub.example/a.pdf": { status: 302, body: "x" } } });
    expect(await fetchPdf("https://pub.example/a.pdf", h.deps)).toEqual({
      ok: false,
      error: "fetch_failed",
    });
    expect(h.bodies).toHaveLength(1);
  });

  test("a 6th redirect is fetch_failed after 6 rows, every 3xx body cancelled", async () => {
    const routes: Record<string, Reply> = {};
    for (let i = 1; i <= 7; i += 1) routes[`https://pub.example/${i}`] = redirect(`/${i + 1}`);
    const h = harness({ routes });
    const cancels: ReturnType<typeof spyOn>[] = [];
    const fetchInner = h.deps.fetch;
    const deps: PdfFetchDeps = {
      ...h.deps,
      fetch: async (url, init) => {
        const res = await fetchInner(url, init);
        const b = h.bodies.at(-1);
        if (b !== undefined) cancels.push(spyOn(b, "cancel"));
        return res;
      },
    };
    expect(await fetchPdf("https://pub.example/1", deps)).toEqual({
      ok: false,
      error: "fetch_failed",
    });
    expect(statuses(h)).toEqual(Array(6).fill("authorized"));
    expect(h.inits).toHaveLength(6);
    expect(cancels).toHaveLength(6);
    for (const c of cancels) expect(c).toHaveBeenCalled();
  });
});
