import { describe, expect, test } from "bun:test";

import { mapSonarHotspotToItem, type SonarHotspotMappedRow } from "./sonarqube-hotspot-mapping.ts";

const CTX = {
  baseUrl: "https://sonarcloud.io/",
  organization: "acme",
  syncedAt: 5_000,
  scmUrlByProjectKey: new Map([["acme_web", "https://github.com/acme/web"]]),
};

/** One `api/hotspots/search` item, as SonarQube Cloud returns it, with people fields planted. */
const HOTSPOT = {
  key: "AYx-hot-1",
  component: "acme_web:src/db/query.ts",
  project: "acme_web",
  securityCategory: "sql-injection",
  vulnerabilityProbability: "HIGH",
  status: "REVIEWED",
  resolution: "SAFE",
  line: 42,
  message: "Make sure using a dynamically formatted SQL query is safe here.",
  assignee: "alice@example.com",
  author: "bob@example.com",
  creationDate: "2026-11-01T10:00:00+0000",
  updateDate: "2026-11-03T10:00:00+0000",
  textRange: { startLine: 42, endLine: 42, startOffset: 4, endOffset: 30 },
  ruleKey: "typescript:S2077",
};

function mapped(raw: unknown): SonarHotspotMappedRow {
  const row = mapSonarHotspotToItem(raw, CTX);
  if (row === null) throw new Error("expected a mapped row");
  return row;
}

describe("sonarqube hotspot mapping", () => {
  test("a security_hotspot item keyed by the hotspot key", () => {
    const row = mapped(HOTSPOT);
    expect(row.service).toBe("sonarqube");
    expect(row.type).toBe("security_hotspot");
    expect(row.externalId).toBe("AYx-hot-1");
    expect(row.title).toBe(HOTSPOT.message);
    expect(row.modifiedAt).toBe(Date.parse("2026-11-03T10:00:00+0000"));
  });

  test("the metadata is exactly the allow-listed keys", () => {
    expect(Object.keys(mapped(HOTSPOT).metadata).sort()).toEqual(
      [
        "key",
        "project_key",
        "component",
        "file_path",
        "line",
        "rule",
        "security_category",
        "vulnerability_probability",
        "status",
        "resolution",
        "creation_date",
        "update_date",
        "canonical_url",
        "scm_url",
      ].sort(),
    );
  });

  test("assignee and author are dropped by construction, wherever they appear", () => {
    const row = mapped(HOTSPOT);
    const text = JSON.stringify(row);
    expect(text).not.toContain("alice@example.com");
    expect(text).not.toContain("bob@example.com");
    expect(row.metadata["assignee"]).toBeUndefined();
    expect(row.metadata["author"]).toBeUndefined();
  });

  test("a project key with a colon is not taken for part of the path", () => {
    const m = mapped({
      ...HOTSPOT,
      project: "com.acme:service",
      component: "com.acme:service:src/db/query.ts",
    }).metadata;
    expect(m["file_path"]).toBe("src/db/query.ts");
  });

  test("the values", () => {
    const m = mapped(HOTSPOT).metadata;
    expect(m["key"]).toBe("AYx-hot-1");
    expect(m["project_key"]).toBe("acme_web");
    expect(m["component"]).toBe("acme_web:src/db/query.ts");
    expect(m["file_path"]).toBe("src/db/query.ts");
    expect(m["line"]).toBe(42);
    expect(m["rule"]).toBe("typescript:S2077");
    expect(m["security_category"]).toBe("sql-injection");
    expect(m["vulnerability_probability"]).toBe("HIGH");
    expect(m["status"]).toBe("REVIEWED");
    expect(m["resolution"]).toBe("SAFE");
    expect(m["scm_url"]).toBe("https://github.com/acme/web");
    expect(m["canonical_url"]).toBe(
      "https://sonarcloud.io/project/security_hotspots?id=acme_web&hotspots=AYx-hot-1",
    );
  });

  test("a hotspot to review has no resolution", () => {
    const { resolution: _drop, ...toReview } = HOTSPOT;
    const m = mapped({ ...toReview, status: "TO_REVIEW" }).metadata;
    expect(m["status"]).toBe("TO_REVIEW");
    expect(m["resolution"]).toBeNull();
  });

  test("an unknown status, resolution or probability maps to null", () => {
    const m = mapped({
      ...HOTSPOT,
      status: "WEIRD",
      resolution: 7,
      vulnerabilityProbability: "huge",
    }).metadata;
    expect(m["status"]).toBeNull();
    expect(m["resolution"]).toBeNull();
    expect(m["vulnerability_probability"]).toBeNull();
  });

  test("the title is the message capped at 200 characters", () => {
    const row = mapped({ ...HOTSPOT, message: "x".repeat(450) });
    expect(row.title).toHaveLength(200);
    expect(row.bodyPreview.length).toBeLessThanOrEqual(200);
  });

  test("no key, or not a record, is no item", () => {
    expect(mapSonarHotspotToItem({ ...HOTSPOT, key: "" }, CTX)).toBeNull();
    expect(mapSonarHotspotToItem({ ...HOTSPOT, key: 3 }, CTX)).toBeNull();
    expect(mapSonarHotspotToItem("nope", CTX)).toBeNull();
  });

  test("a hotspot without `project` has project_key null, not an empty string", () => {
    const { project: _drop, ...noProject } = HOTSPOT;
    const row = mapped(noProject);
    expect(row.metadata["project_key"]).toBeNull();
    expect(row.metadata["scm_url"]).toBeNull();
    expect(row.canonicalUrl).toBe(
      "https://sonarcloud.io/project/security_hotspots?hotspots=AYx-hot-1",
    );
  });

  test("a hotspot without `project` takes the project the pass walked", () => {
    const { project: _drop, ...noProject } = HOTSPOT;
    const row = mapSonarHotspotToItem(noProject, { ...CTX, walkedProjectKey: "acme_web" });
    expect(row?.metadata["project_key"]).toBe("acme_web");
    expect(row?.metadata["scm_url"]).toBe("https://github.com/acme/web");
    expect(row?.canonicalUrl).toBe(
      "https://sonarcloud.io/project/security_hotspots?id=acme_web&hotspots=AYx-hot-1",
    );
  });

  test("the hotspot's own `project` wins over the walked one", () => {
    const row = mapSonarHotspotToItem(HOTSPOT, { ...CTX, walkedProjectKey: "elsewhere" });
    expect(row?.metadata["project_key"]).toBe("acme_web");
  });

  test("a project without an scm link has scm_url null", () => {
    expect(mapped({ ...HOTSPOT, project: "other" }).metadata["scm_url"]).toBeNull();
  });
});
