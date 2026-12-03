import { describe, expect, test } from "bun:test";
import { scrubPlanForPricing } from "./iac-plan-scrub.ts";

type Json = Record<string, unknown>;

function scrub(plan: unknown): Json {
  const out = scrubPlanForPricing(JSON.stringify(plan));
  if (out === null) throw new Error("scrub refused");
  return JSON.parse(out) as Json;
}

function at(v: unknown, ...path: Array<string | number>): unknown {
  let cur = v;
  for (const k of path) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string | number, unknown>)[k];
  }
  return cur;
}

const resource = (values: Json, sensitive: unknown): Json => ({
  address: "aws_db_instance.main",
  mode: "managed",
  type: "aws_db_instance",
  name: "main",
  provider_name: "registry.terraform.io/hashicorp/aws",
  values,
  sensitive_values: sensitive,
});

function plan(extra: Json = {}): Json {
  return {
    format_version: "1.2",
    terraform_version: "1.9.0",
    variables: { db_password: { value: "hunter2" } },
    output_changes: { pw: { after: "hunter2" } },
    checks: [{ status: "pass" }],
    resource_drift: [{ address: "x" }],
    planned_values: {
      outputs: { pw: { value: "hunter2", sensitive: true } },
      root_module: {
        resources: [
          resource({ instance_class: "db.t3.micro", password: "hunter2" }, { password: true }),
        ],
        child_modules: [
          {
            address: "module.a",
            resources: [resource({ size: 10, token: "tok-a" }, { token: true })],
            child_modules: [
              {
                address: "module.a.module.b",
                resources: [resource({ size: 20, token: "tok-b" }, { token: true })],
              },
            ],
          },
        ],
      },
    },
    resource_changes: [
      {
        address: "aws_db_instance.main",
        mode: "managed",
        type: "aws_db_instance",
        name: "main",
        provider_name: "registry.terraform.io/hashicorp/aws",
        change: {
          actions: ["create"],
          before: null,
          after: { instance_class: "db.t3.micro", password: "hunter2", tags: { a: "1", s: "sec" } },
          after_unknown: { id: true },
          before_sensitive: false,
          after_sensitive: { password: true, tags: { s: true } },
          importing: { id: "imp" },
          generated_config: 'password = "hunter2"',
          after_identity: { id: "x" },
          before_identity: { id: "y" },
          replace_paths: [["a"]],
          future_field: "hunter2",
        },
        future_rc_field: "hunter2",
      },
    ],
    prior_state: {
      format_version: "1.0",
      terraform_version: "1.9.0",
      secret_top: "hunter2",
      values: {
        outputs: { pw: { value: "hunter2" } },
        unknown_values_key: "hunter2",
        root_module: {
          resources: [resource({ size: 5, password: "hunter2" }, { password: true })],
          child_modules: [
            {
              address: "module.a",
              resources: [resource({ size: 6, token: "tok-p" }, { token: true })],
              child_modules: [
                {
                  address: "module.a.module.b",
                  resources: [resource({ size: 7, token: "tok-q" }, { token: true })],
                },
              ],
            },
          ],
        },
      },
    },
    configuration: {
      provider_config: { aws: { expressions: { access_key: { constant_value: "AKIA" } } } },
      root_module: {
        variables: { db_password: { default: "hunter2" } },
        outputs: { pw: { expression: { constant_value: "hunter2" } } },
        resources: [
          {
            address: "aws_db_instance.main",
            mode: "managed",
            type: "aws_db_instance",
            name: "main",
            provider_config_key: "aws",
            schema_version: 1,
            provisioners: [
              { type: "local-exec", expressions: { command: { constant_value: "x" } } },
            ],
            count_expression: { constant_value: 2 },
            for_each_expression: { references: ["var.x"] },
            depends_on: ["x"],
            future_cfg: "hunter2",
            expressions: {
              instance_class: { constant_value: "db.t3.micro" },
              password: { references: ["var.db_password"] },
              literal_obj: { constant_value: { references: ["secret"] } },
              block: [{ inner: { constant_value: "hunter2", references: ["var.inner"] } }],
            },
          },
        ],
        module_calls: {
          a: {
            source: "git::https://user:pw@example.com/mod.git",
            expressions: { size: { constant_value: 10 }, key: { references: ["var.k"] } },
            module: {
              variables: { k: { default: "hunter2" } },
              resources: [
                {
                  address: "aws_x.y",
                  mode: "managed",
                  type: "aws_x",
                  name: "y",
                  expressions: { v: { constant_value: "hunter2" }, r: { references: ["var.k"] } },
                },
              ],
            },
          },
        },
      },
    },
    ...extra,
  };
}

describe("scrubPlanForPricing (Phase 8 S5c): sensitive values and literals never reach Infracost", () => {
  const out = scrub(plan());
  const text = JSON.stringify(out);

  test("no secret literal survives anywhere", () => {
    for (const s of [
      "hunter2",
      "tok-a",
      "tok-b",
      "tok-p",
      "tok-q",
      "AKIA",
      "secret",
      "imp",
      "pw@",
    ]) {
      expect(text).not.toContain(s);
    }
  });

  test("top level keeps only the allowlist", () => {
    expect(Object.keys(out).sort()).toEqual([
      "configuration",
      "format_version",
      "planned_values",
      "prior_state",
      "resource_changes",
      "terraform_version",
    ]);
  });

  test("sensitive attributes in after, before, planned_values and prior_state are null", () => {
    expect(at(out, "resource_changes", 0, "change", "after", "password")).toBeNull();
    expect(
      at(out, "planned_values", "root_module", "resources", 0, "values", "password"),
    ).toBeNull();
    expect(
      at(out, "prior_state", "values", "root_module", "resources", 0, "values", "password"),
    ).toBeNull();
  });

  test("a nested mask recurses and a non-sensitive attribute survives byte-equal", () => {
    expect(at(out, "resource_changes", 0, "change", "after", "tags")).toEqual({ a: "1", s: null });
    expect(at(out, "resource_changes", 0, "change", "after", "instance_class")).toBe("db.t3.micro");
    expect(
      at(out, "planned_values", "root_module", "resources", 0, "values", "instance_class"),
    ).toBe("db.t3.micro");
  });

  test("child_modules two levels deep are masked in planned_values and prior_state", () => {
    const pv = ["planned_values", "root_module", "child_modules", 0] as const;
    expect(at(out, ...pv, "resources", 0, "values")).toEqual({ size: 10, token: null });
    expect(at(out, ...pv, "child_modules", 0, "resources", 0, "values")).toEqual({
      size: 20,
      token: null,
    });
    const ps = ["prior_state", "values", "root_module", "child_modules", 0] as const;
    expect(at(out, ...ps, "resources", 0, "values")).toEqual({ size: 6, token: null });
    expect(at(out, ...ps, "child_modules", 0, "resources", 0, "values")).toEqual({
      size: 7,
      token: null,
    });
  });

  test("planned_values and prior_state are allowlisted", () => {
    expect(Object.keys(at(out, "planned_values") as Json)).toEqual(["root_module"]);
    expect(Object.keys(at(out, "prior_state") as Json).sort()).toEqual([
      "format_version",
      "terraform_version",
      "values",
    ]);
    expect(Object.keys(at(out, "prior_state", "values") as Json)).toEqual(["root_module"]);
  });

  test("resource_changes entries and change are allowlisted", () => {
    const rc = at(out, "resource_changes", 0) as Json;
    expect(Object.keys(rc).sort()).toEqual([
      "address",
      "change",
      "mode",
      "name",
      "provider_name",
      "type",
    ]);
    expect(Object.keys(rc["change"] as Json).sort()).toEqual([
      "actions",
      "after",
      "after_sensitive",
      "after_unknown",
      "before",
      "before_sensitive",
    ]);
  });

  test("configuration keeps structure and references only", () => {
    expect(Object.keys(at(out, "configuration") as Json)).toEqual([
      "provider_config",
      "root_module",
    ]);
    // The provider keeps no credential literal (only a validated region; see iac-plan-scrub-region.test.ts).
    expect(at(out, "configuration", "provider_config")).toEqual({ aws: { expressions: {} } });
    expect(Object.keys(at(out, "configuration", "root_module") as Json).sort()).toEqual([
      "module_calls",
      "resources",
    ]);
    const r = at(out, "configuration", "root_module", "resources", 0) as Json;
    expect(Object.keys(r).sort()).toEqual([
      "address",
      "expressions",
      "mode",
      "name",
      "provider_config_key",
      "schema_version",
      "type",
    ]);
    expect(r["expressions"]).toEqual({
      instance_class: {},
      password: { references: ["var.db_password"] },
      literal_obj: {},
      block: [{ inner: { references: ["var.inner"] } }],
    });
    const call = at(out, "configuration", "root_module", "module_calls", "a") as Json;
    expect(Object.keys(call).sort()).toEqual(["expressions", "module"]);
    expect(call["expressions"]).toEqual({ size: {}, key: { references: ["var.k"] } });
    expect(Object.keys(call["module"] as Json)).toEqual(["resources"]);
    expect(at(call, "module", "resources", 0, "expressions")).toEqual({
      v: {},
      r: { references: ["var.k"] },
    });
  });

  test("references must be an array of strings", () => {
    const p = plan();
    const exprs = at(p, "configuration", "root_module", "resources", 0, "expressions") as Json;
    exprs["password"] = { references: ["ok", 3] };
    expect(
      at(scrub(p), "configuration", "root_module", "resources", 0, "expressions", "password"),
    ).toEqual({});
  });
});

describe("masks fail closed", () => {
  function maskOne(value: unknown, mask: unknown): unknown {
    const p = plan();
    const change = at(p, "resource_changes", 0, "change") as Json;
    change["after"] = { v: value };
    change["after_sensitive"] = { v: mask };
    return at(scrub(p), "resource_changes", 0, "change", "after", "v");
  }

  test("a container mismatch nulls the value", () => {
    expect(maskOne({ a: "x" }, [true])).toBeNull();
    expect(maskOne(["x"], { a: true })).toBeNull();
  });

  test("a non-boolean scalar mask nulls the value", () => {
    expect(maskOne("x", "true")).toBeNull();
    expect(maskOne("x", 1)).toBeNull();
  });

  test("false and absent masks leave the value", () => {
    expect(maskOne("x", false)).toBe("x");
    expect(maskOne({ a: "x" }, {})).toEqual({ a: "x" });
  });

  test("a __proto__-keyed mask is not matched through the prototype", () => {
    const p = plan();
    const change = at(p, "resource_changes", 0, "change") as Json;
    change["after"] = { toString: "keep" };
    change["after_sensitive"] = JSON.parse('{"__proto__": {"toString": true}}');
    expect(at(scrub(p), "resource_changes", 0, "change", "after", "toString")).toBe("keep");
  });

  test("a mask past depth 32 nulls the value", () => {
    let value: unknown = "deep";
    let mask: unknown = false;
    for (let i = 0; i < 40; i++) {
      value = { n: value };
      mask = { n: mask };
    }
    const masked = JSON.stringify(maskOne(value, mask));
    expect(masked).not.toContain("deep");
    expect(masked).toContain("null");
  });
});

describe("shape refusals return null", () => {
  const refuse = (p: unknown): void => {
    expect(scrubPlanForPricing(JSON.stringify(p))).toBeNull();
  };

  test("bad JSON and a non-object root", () => {
    expect(scrubPlanForPricing("{nope")).toBeNull();
    refuse([1]);
    refuse("x");
  });

  test("resource_changes not an array, a non-object entry, a missing or non-object change", () => {
    refuse(plan({ resource_changes: {} }));
    refuse(plan({ resource_changes: [1] }));
    refuse(plan({ resource_changes: [{ address: "a" }] }));
    refuse(plan({ resource_changes: [{ address: "a", change: "x" }] }));
  });

  test("child_modules not an array, and a non-object prior_state.values", () => {
    const p = plan();
    (at(p, "planned_values", "root_module") as Json)["child_modules"] = {};
    refuse(p);
    const q = plan();
    (at(q, "prior_state") as Json)["values"] = "x";
    refuse(q);
  });

  test("a non-object module_calls entry, resources not an array", () => {
    const p = plan();
    (at(p, "configuration", "root_module", "module_calls") as Json)["a"] = "x";
    refuse(p);
    const q = plan();
    (at(q, "configuration", "root_module") as Json)["resources"] = {};
    refuse(q);
  });

  test("33 nested module_calls are refused", () => {
    let mod: Json = { resources: [] };
    for (let i = 0; i < 33; i++) mod = { module_calls: { m: { module: mod } } };
    refuse(plan({ configuration: { root_module: mod } }));
  });

  test("absent optional sections are fine", () => {
    const out = scrubPlanForPricing(
      JSON.stringify({ format_version: "1.2", resource_changes: [] }),
    );
    expect(out).not.toBeNull();
    expect(JSON.parse(out as string)).toEqual({ format_version: "1.2", resource_changes: [] });
  });
});
