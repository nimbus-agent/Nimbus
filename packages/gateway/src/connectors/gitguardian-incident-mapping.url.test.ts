import { describe, expect, test } from "bun:test";
import { ctx, EU, incident, map, SYNCED, US } from "./gitguardian-incident-fixtures.ts";

describe("mapGitguardianIncidentToItem links and times", () => {
  describe("gitguardian_url", () => {
    const urlFor = (apiBase: string, gitguardianUrl: unknown) => {
      const row = map(incident({ gitguardian_url: gitguardianUrl }), ctx({ apiBase }));
      return { url: row?.url, canonicalUrl: row?.canonicalUrl };
    };

    test("kept: the US dashboard for the US API", () => {
      const u = "https://dashboard.gitguardian.com/workspace/1/incidents/4242";
      expect(urlFor(US, u)).toEqual({ url: u, canonicalUrl: u });
    });

    test("kept: the EU dashboard for the EU API", () => {
      const u = "https://dashboard.eu1.gitguardian.com/workspace/1/incidents/4242";
      expect(urlFor(EU, u)).toEqual({ url: u, canonicalUrl: u });
    });

    test("kept: the API's own host for a self-hosted base", () => {
      const u = "https://gg.acme.example:8443/workspace/1/incidents/4242";
      expect(urlFor("https://gg.acme.example:8443/exposed/v1", u)).toEqual({
        url: u,
        canonicalUrl: u,
      });
    });

    test.each([
      ["another host", US, "https://evil.example/workspace/1/incidents/4242"],
      ["the EU dashboard for the US API", US, "https://dashboard.eu1.gitguardian.com/x"],
      ["the API host itself on SaaS", US, "https://api.gitguardian.com/x"],
      ["http", US, "http://dashboard.gitguardian.com/x"],
      ["userinfo", US, "https://user:pw@dashboard.gitguardian.com/x"],
      ["a username only", US, "https://user@dashboard.gitguardian.com/x"],
      ["an unparseable value", US, "not a url"],
      ["a wrong-typed value", US, 42],
      ["a missing value", US, undefined],
    ])("dropped: %s", (_name, apiBase, value) => {
      expect(urlFor(apiBase, value)).toEqual({ url: null, canonicalUrl: null });
    });

    test("an unparseable API base keeps no URL", () => {
      expect(urlFor("not a url", "https://dashboard.gitguardian.com/x")).toEqual({
        url: null,
        canonicalUrl: null,
      });
    });

    test("a URL over the cap is dropped whole, never truncated", () => {
      const long = `https://dashboard.gitguardian.com/${"a".repeat(1100)}`;
      expect(urlFor(US, long)).toEqual({ url: null, canonicalUrl: null });
      const atCap = `https://dashboard.gitguardian.com/${"a".repeat(1024 - 34)}`;
      expect(atCap).toHaveLength(1024);
      expect(urlFor(US, atCap)).toEqual({ url: atCap, canonicalUrl: atCap });
    });

    test("share_url is never used as the link", () => {
      const row = map(incident({ gitguardian_url: null }));
      expect(row?.url).toBeNull();
      expect(JSON.stringify(row)).not.toContain("share");
    });
  });

  describe("modifiedAt", () => {
    test("is the latest parseable of date, resolved_at, ignored_at", () => {
      const row = map(
        incident({
          date: "2026-12-01T00:00:00Z",
          resolved_at: "2026-12-05T00:00:00Z",
          ignored_at: "2026-12-03T00:00:00Z",
        }),
      );
      expect(row?.modifiedAt).toBe(Date.parse("2026-12-05T00:00:00Z"));
    });

    test("skips unparseable and wrong-typed values", () => {
      const row = map(
        incident({ date: "2026-12-01T00:00:00Z", resolved_at: "garbage", ignored_at: 5 }),
      );
      expect(row?.modifiedAt).toBe(Date.parse("2026-12-01T00:00:00Z"));
    });

    test("falls back to syncedAt when none parses", () => {
      const row = map(incident({ date: null, resolved_at: "", ignored_at: undefined }));
      expect(row?.modifiedAt).toBe(SYNCED);
    });
  });
});
