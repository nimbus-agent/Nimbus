import { describe, expect, test } from "bun:test";

import { entityOf, parseCatalogInfo } from "./catalog-info.ts";

const TWO = `apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: payments
  annotations:
    github.com/project-slug: acme/pay
    pagerduty.com/service-id: PXYZ
    pagerduty.com/integration-key: secret-ish
    unrelated/key: x
spec:
  type: service
  lifecycle: production
  owner: group:default/payments-team
  system: billing
---
apiVersion: backstage.io/v1alpha1
kind: Group
metadata:
  name: payments-team
  namespace: platform
spec:
  type: team
---
apiVersion: backstage.io/v1alpha1
kind: Location
metadata:
  name: ignored
`;

describe("parseCatalogInfo", () => {
  test("reads Components and Groups, keeps only the annotations S1c/S1d read", () => {
    const { entities, errors } = parseCatalogInfo(TWO);
    expect(errors).toEqual([]);
    expect(entities).toEqual([
      {
        kind: "Component",
        name: "payments",
        namespace: "default",
        owner: "group:default/payments-team",
        system: "billing",
        lifecycle: "production",
        type: "service",
        annotations: { "github.com/project-slug": "acme/pay", "pagerduty.com/service-id": "PXYZ" },
        repos: ["github:acme/pay"],
      },
      {
        kind: "Group",
        name: "payments-team",
        namespace: "platform",
        owner: null,
        system: null,
        lifecycle: null,
        type: "team",
        annotations: {},
        repos: [],
      },
    ]);
  });

  test("empty documents are skipped, not errors", () => {
    expect(parseCatalogInfo("---\n# nothing\n---\n").errors).toEqual([]);
  });

  test("a custom tag is an error, never code", () => {
    const { entities, errors } = parseCatalogInfo("x: !!js/function 'function(){}'\n");
    expect(entities).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  test("invalid YAML is an error, never a throw", () => {
    expect(parseCatalogInfo("a: [unclosed\n").errors).toHaveLength(1);
  });

  test("an alias bomb returns promptly", () => {
    const bomb = `a: &a ["x","x","x","x","x","x","x","x","x"]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a]\nc: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b]\nd: &d [*c,*c,*c,*c,*c,*c,*c,*c,*c]\ne: [*d,*d,*d,*d,*d,*d,*d,*d,*d]\n`;
    const t0 = performance.now();
    parseCatalogInfo(bomb);
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  test("deep nesting is an error entry, not a crash", () => {
    const deep = `${"[".repeat(20_000)}${"]".repeat(20_000)}\n`;
    expect(() => parseCatalogInfo(deep)).not.toThrow();
  });

  test("at most 100 documents are read", () => {
    const doc = "apiVersion: backstage.io/v1alpha1\nkind: System\nmetadata:\n  name: s\n";
    const many = Array.from({ length: 101 }, () => doc).join("---\n");
    const { entities, errors } = parseCatalogInfo(many);
    expect(entities).toHaveLength(100);
    expect(errors.some((e) => e.includes("100"))).toBe(true);
  });
});

describe("entityOf (API entities, Phase 8 S1c)", () => {
  const component = (annotations: Record<string, string>, extra: Record<string, unknown> = {}) => ({
    apiVersion: "backstage.io/v1alpha1",
    kind: "Component",
    metadata: { name: "pay", namespace: "payments", annotations },
    spec: { owner: "group:payments-team", type: "service", lifecycle: "production" },
    ...extra,
  });

  test("an API Component: namespace, owner and its repos from the three annotations, once each", () => {
    const r = entityOf(
      component({
        "github.com/project-slug": "acme/pay",
        "backstage.io/source-location": "url:https://github.com/acme/pay/tree/main/",
      }),
    );
    expect(r).toMatchObject({
      kind: "entity",
      entity: {
        name: "pay",
        namespace: "payments",
        owner: "group:payments-team",
        repos: ["github:acme/pay"],
      },
    });
  });

  test("source-location: a .git suffix and a GitLab subgroup", () => {
    const gh = entityOf(
      component({ "backstage.io/source-location": "url:https://github.com/acme/pay.git" }),
    );
    expect(gh).toMatchObject({ entity: { repos: ["github:acme/pay"] } });
    const gl = entityOf(
      component({
        "backstage.io/source-location": "url:https://gitlab.com/acme/platform/pay/-/tree/main/",
        "gitlab.com/project-slug": "acme/platform/pay",
      }),
    );
    expect(gl).toMatchObject({ entity: { repos: ["gitlab:acme/platform/pay"] } });
    const other = entityOf(
      component({ "backstage.io/source-location": "url:https://bitbucket.org/a/b/" }),
    );
    expect(other).toMatchObject({ entity: { repos: [] } });
  });

  test("a GitHub repo is exactly owner/name: org pages, an empty name and a deeper slug are not repos", () => {
    for (const annotations of [
      { "backstage.io/source-location": "url:https://github.com/orgs/acme/teams" },
      { "backstage.io/source-location": "url:https://github.com/acme/.git" },
      { "github.com/project-slug": "a/b/c" },
    ]) {
      expect(entityOf(component(annotations))).toMatchObject({ entity: { repos: [] } });
    }
  });

  test("no metadata.name is an error; a Location is ignored; a non-object is an error", () => {
    expect(entityOf({ ...component({}), metadata: {} })).toEqual({
      kind: "error",
      error: "Component without metadata.name",
    });
    expect(
      entityOf({ apiVersion: "backstage.io/v1alpha1", kind: "Location", metadata: { name: "x" } }),
    ).toEqual({ kind: "ignored" });
    expect(entityOf("nope")).toEqual({ kind: "error", error: "not an object" });
  });
});

describe("a source-location that names no repository", () => {
  test.each([
    "dir:./docs",
    "url:not a url",
    "url:https://dev.azure.com/acme/_git/payments",
    "url:https://github.com/acme",
    "url:https://gitlab.com/acme",
    "url:https://github.com.example.net/acme/payments",
  ])("%s keeps the entity and binds no repository", (location) => {
    const outcome = entityOf({
      apiVersion: "backstage.io/v1alpha1",
      kind: "Component",
      metadata: { name: "payments", annotations: { "backstage.io/source-location": location } },
    });
    expect(outcome.kind === "entity" ? outcome.entity.repos : outcome).toEqual([]);
  });
});
