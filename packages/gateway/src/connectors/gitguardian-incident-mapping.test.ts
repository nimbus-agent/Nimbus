import { describe, expect, test } from "bun:test";
import {
  type GitguardianOccurrenceFields,
  mapGitguardianIncidentToItem,
  shapeOccurrence,
} from "./gitguardian-incident-mapping.ts";

const US = "https://api.gitguardian.com/v1";
const EU = "https://api.eu1.gitguardian.com/v1";
const SYNCED = 1_700_000_000_000;

const G2_KEYS = [
  "incident_id",
  "severity",
  "status",
  "validity",
  "secret_revoked",
  "occurrences_count",
  "regression",
  "detector",
  "detector_display_name",
  "detector_family",
  "date",
  "resolved_at",
  "ignored_at",
  "ignore_reason",
  "source_type",
  "source_full_name",
  "source_url",
  "file_path",
  "commit_sha",
  "occurrence_url",
  "occurrence_date",
  "occurrence_synced_count",
].sort();

function incident(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 4242,
    date: "2026-12-01T10:00:00Z",
    status: "TRIGGERED",
    severity: "High",
    validity: "valid",
    secret_revoked: false,
    occurrences_count: 3,
    regression: false,
    incident_name: "Generic High Entropy Secret in acme/pay",
    risk_score: 77,
    triggered_at: "2026-12-01T10:00:00Z",
    resolved_at: null,
    ignored_at: null,
    ignore_reason: null,
    assignee_email: "PLANT-assignee@example.com",
    gitguardian_url: "https://dashboard.gitguardian.com/workspace/1/incidents/4242",
    secret_hash: "PLANT-HASH-1",
    hmsl_hash: "PLANT-HMSL-2",
    secret_id: "PLANT-ID-3",
    share_url: "https://dashboard.gitguardian.com/share/PLANT-SHARE-4",
    matches: [{ name: "PLANT-MATCH-5" }],
    feedback_list: [{ comment: "PLANT-6" }],
    secret_value: "PLANT-7",
    author_info: { name: "PLANT-8" },
    secret_presence: "PLANT-presence",
    custom_tags: ["PLANT-custom"],
    tags: ["PLANT-tag"],
    destination_tickets: [{ id: "PLANT-ticket" }],
    public_exposure: "PLANT-exposure",
    occurrences: [{ matches: [{ name: "PLANT-11" }] }],
    detector: {
      name: "generic_high_entropy_secret",
      display_name: "Generic High Entropy Secret",
      nature: "specific",
      family: "generic",
      revocation_credentials: { token: "PLANT-9" },
    },
    ...over,
  };
}

const OCC: GitguardianOccurrenceFields = {
  source_type: "github",
  source_full_name: "acme/pay",
  source_url: "https://github.com/acme/pay",
  file_path: "src/config.ts",
  commit_sha: "abc123",
  occurrence_url: "https://github.com/acme/pay/blob/abc123/src/config.ts",
  occurrence_date: "2026-11-30T09:00:00Z",
};

function ctx(over: Partial<Parameters<typeof mapGitguardianIncidentToItem>[1]> = {}) {
  return {
    syncedAt: SYNCED,
    apiBase: US,
    occurrence: OCC,
    occurrenceSyncedCount: 3,
    ...over,
  };
}

function map(raw: unknown, c = ctx()) {
  return mapGitguardianIncidentToItem(raw, c);
}

describe("mapGitguardianIncidentToItem", () => {
  test("builds the row and exactly the G2 metadata keys", () => {
    const row = map(incident());
    expect(row).not.toBeNull();
    expect(row?.service).toBe("gitguardian");
    expect(row?.type).toBe("secret_incident");
    expect(row?.externalId).toBe("4242");
    expect(row?.title).toBe("Generic High Entropy Secret in acme/pay");
    expect(row?.bodyPreview).toBe(row?.title);
    expect(row?.syncedAt).toBe(SYNCED);
    expect(Object.keys(row?.metadata ?? {}).sort()).toEqual(G2_KEYS);
    expect(row?.metadata).toEqual({
      incident_id: 4242,
      severity: "high",
      status: "TRIGGERED",
      validity: "valid",
      secret_revoked: false,
      occurrences_count: 3,
      regression: false,
      detector: "generic_high_entropy_secret",
      detector_display_name: "Generic High Entropy Secret",
      detector_family: "generic",
      date: "2026-12-01T10:00:00Z",
      resolved_at: null,
      ignored_at: null,
      ignore_reason: null,
      ...OCC,
      occurrence_synced_count: 3,
    });
  });

  test("no PLANT- string from any dropped field reaches the row, with or without occurrence data", () => {
    const occRaw = {
      id: 9,
      sha: "abc123",
      filepath: "src/config.ts",
      url: "https://github.com/acme/pay/blob/abc123/src/config.ts",
      date: "2026-11-30T09:00:00Z",
      matches: [{ name: "PLANT-OCC-MATCH" }],
      author_name: "PLANT-AUTHOR",
      author_info: { name: "PLANT-AUTHOR-INFO" },
      presence: "PLANT-PRESENCE",
      source: {
        type: "github",
        full_name: "acme/pay",
        url: "https://github.com/acme/pay",
        provider_metadata: { token: "PLANT-PROVIDER" },
      },
    };
    const shaped = shapeOccurrence(occRaw);
    expect(JSON.stringify(shaped)).not.toContain("PLANT-");
    expect(Object.keys(shaped).sort()).toEqual(
      [
        "source_type",
        "source_full_name",
        "source_url",
        "file_path",
        "commit_sha",
        "occurrence_url",
        "occurrence_date",
      ].sort(),
    );
    for (const occurrence of [shaped, null]) {
      const row = map(incident(), ctx({ occurrence }));
      expect(JSON.stringify(row)).not.toContain("PLANT-");
    }
  });

  test("the dropped fields are absent from the metadata by name", () => {
    const meta = map(incident())?.metadata ?? {};
    for (const key of [
      "secret_hash",
      "hmsl_hash",
      "secret_id",
      "matches",
      "share_url",
      "feedback_list",
      "secret_presence",
      "author_info",
      "author_name",
      "assignee_email",
      "custom_tags",
      "tags",
      "destination_tickets",
      "public_exposure",
      "risk_score",
      "occurrences",
      "secret_value",
      "revocation_credentials",
      "provider_metadata",
    ]) {
      expect(Object.hasOwn(meta, key)).toBe(false);
    }
  });

  test("wrong-typed scalars become null", () => {
    const row = map(
      incident({
        severity: 7,
        status: 1,
        validity: {},
        secret_revoked: "yes",
        occurrences_count: "3",
        regression: 1,
        date: 5,
        resolved_at: false,
        ignored_at: [],
        ignore_reason: 9,
        detector: "not-an-object",
      }),
      ctx({ occurrenceSyncedCount: null, occurrence: null }),
    );
    expect(row?.metadata).toEqual({
      incident_id: 4242,
      severity: null,
      status: null,
      validity: null,
      secret_revoked: null,
      occurrences_count: null,
      regression: null,
      detector: null,
      detector_display_name: null,
      detector_family: null,
      date: null,
      resolved_at: null,
      ignored_at: null,
      ignore_reason: null,
      source_type: null,
      source_full_name: null,
      source_url: null,
      file_path: null,
      commit_sha: null,
      occurrence_url: null,
      occurrence_date: null,
      occurrence_synced_count: null,
    });
  });

  test("strings are capped (name 200, URLs and paths 1024, others 256)", () => {
    const row = map(
      incident({
        incident_name: "n".repeat(500),
        status: "s".repeat(500),
        detector: { name: "d".repeat(500), display_name: "x".repeat(500), family: "f".repeat(500) },
      }),
      ctx({
        occurrence: shapeOccurrence({
          filepath: "p".repeat(3000),
          url: "u".repeat(3000),
          sha: "c".repeat(3000),
          source: { type: "t".repeat(3000), full_name: "r".repeat(3000), url: "l".repeat(3000) },
        }),
      }),
    );
    expect(row?.title).toHaveLength(200);
    const m = row?.metadata ?? {};
    expect(String(m["status"])).toHaveLength(256);
    expect(String(m["detector"])).toHaveLength(256);
    expect(String(m["detector_display_name"])).toHaveLength(256);
    expect(String(m["detector_family"])).toHaveLength(256);
    expect(String(m["file_path"])).toHaveLength(1024);
    expect(String(m["occurrence_url"])).toHaveLength(1024);
    expect(String(m["source_url"])).toHaveLength(1024);
    expect(String(m["commit_sha"])).toHaveLength(256);
    expect(String(m["source_type"])).toHaveLength(256);
    expect(String(m["source_full_name"])).toHaveLength(256);
  });

  test.each([
    ["missing", undefined],
    ["zero", 0],
    ["negative", -1],
    ["fractional", 1.5],
    ["string", "4242"],
    ["unsafe", 2 ** 60],
    ["null", null],
  ])("an id that is %s gives a null row", (_name, id) => {
    const raw = incident();
    if (id === undefined) {
      delete raw["id"];
    } else {
      raw["id"] = id;
    }
    expect(map(raw)).toBeNull();
  });

  test.each([[null], [undefined], ["x"], [3], [[]], [true]])(
    "a non-object %p gives a null row",
    (raw) => {
      expect(map(raw)).toBeNull();
    },
  );

  test("the title falls back to the detector display name, then to the id", () => {
    expect(map(incident({ incident_name: null }))?.title).toBe("Generic High Entropy Secret");
    expect(map(incident({ incident_name: "   " }))?.title).toBe("Generic High Entropy Secret");
    expect(map(incident({ incident_name: null, detector: { name: "x" } }))?.title).toBe(
      "GitGuardian incident 4242",
    );
    expect(map(incident({ incident_name: "", detector: null }))?.title).toBe(
      "GitGuardian incident 4242",
    );
  });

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

  test("severity is lower-cased and the status stays upper-case", () => {
    const m = map(incident({ severity: "CRITICAL", status: "RESOLVED" }))?.metadata ?? {};
    expect(m["severity"]).toBe("critical");
    expect(m["status"]).toBe("RESOLVED");
  });

  test("occurrence_synced_count follows the context, integers only", () => {
    expect(
      map(incident(), ctx({ occurrenceSyncedCount: 0 }))?.metadata["occurrence_synced_count"],
    ).toBe(0);
    expect(
      map(incident(), ctx({ occurrenceSyncedCount: null }))?.metadata["occurrence_synced_count"],
    ).toBeNull();
    expect(
      map(incident(), ctx({ occurrenceSyncedCount: 1.5 }))?.metadata["occurrence_synced_count"],
    ).toBeNull();
  });

  test("a carried-forward occurrence with wrong-typed values is narrowed to null", () => {
    const bad = { ...OCC, file_path: 5, source_type: {} } as unknown as GitguardianOccurrenceFields;
    const m = map(incident(), ctx({ occurrence: bad }))?.metadata ?? {};
    expect(m["file_path"]).toBeNull();
    expect(m["source_type"]).toBeNull();
    expect(m["commit_sha"]).toBe("abc123");
  });
});

describe("shapeOccurrence", () => {
  test("reads the seven fields field by field", () => {
    expect(
      shapeOccurrence({
        filepath: "a/b.ts",
        sha: "s1",
        url: "https://github.com/x/y/blob/s1/a/b.ts",
        date: "2026-11-30T09:00:00Z",
        source: { type: "gitlab", full_name: "x/y", url: "https://gitlab.com/x/y" },
      }),
    ).toEqual({
      source_type: "gitlab",
      source_full_name: "x/y",
      source_url: "https://gitlab.com/x/y",
      file_path: "a/b.ts",
      commit_sha: "s1",
      occurrence_url: "https://github.com/x/y/blob/s1/a/b.ts",
      occurrence_date: "2026-11-30T09:00:00Z",
    });
  });

  test.each([[null], [undefined], ["x"], [4], [[]], [{ source: "no" }], [{ source: [] }]])(
    "a malformed input %p gives all-null fields",
    (raw) => {
      expect(shapeOccurrence(raw)).toEqual({
        source_type: null,
        source_full_name: null,
        source_url: null,
        file_path: null,
        commit_sha: null,
        occurrence_url: null,
        occurrence_date: null,
      });
    },
  );

  test("wrong-typed members become null", () => {
    const s = shapeOccurrence({ filepath: 1, sha: [], url: {}, date: false, source: { type: 3 } });
    expect(Object.values(s).every((v) => v === null)).toBe(true);
  });
});
