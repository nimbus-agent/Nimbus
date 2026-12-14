import { describe, expect, test } from "bun:test";
import {
  BASE_INCIDENT_FIELDS,
  ctx,
  G2_KEYS,
  incident,
  map,
  OCC,
  OCC_RAW,
  OCCURRENCE_FIELDS,
  SYNCED,
} from "./gitguardian-incident-fixtures.ts";
import {
  type GitguardianOccurrenceFields,
  shapeOccurrence,
} from "./gitguardian-incident-mapping.ts";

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
    const shaped = shapeOccurrence(OCC_RAW);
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

  test("the fixtures carry every base incident and occurrence field", () => {
    expect(Object.keys(incident())).toEqual(expect.arrayContaining(BASE_INCIDENT_FIELDS));
    expect(Object.keys(OCC_RAW).sort()).toEqual([...OCCURRENCE_FIELDS].sort());
  });

  test("the dropped fields are absent from the metadata by name", () => {
    const meta = map(incident())?.metadata ?? {};
    for (const key of [
      "secret_hash",
      "assignee_id",
      "ignorer_id",
      "ignorer_api_token_id",
      "resolver_id",
      "resolver_api_token_id",
      "severity_rule_id",
      "due_at",
      "is_vaulted",
      "triggered_at",
      "kind",
      "change_type",
      "incident_name",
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
