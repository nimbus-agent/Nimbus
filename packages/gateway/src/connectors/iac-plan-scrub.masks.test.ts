import { describe, expect, test } from "bun:test";
import { scrubPlanForPricing } from "./iac-plan-scrub.ts";

/** The `values` of one planned resource after scrubbing, under the given sensitivity mask. */
function masked(values: unknown, mask: unknown): unknown {
  const out = scrubPlanForPricing(
    JSON.stringify({
      planned_values: {
        root_module: {
          resources: [{ address: "a.b", values, sensitive_values: mask }],
        },
      },
    }),
  );
  if (out === null) throw new Error("scrub refused");
  return (
    JSON.parse(out) as { planned_values: { root_module: { resources: [{ values: unknown }] } } }
  ).planned_values.root_module.resources[0].values;
}

/** `depth` objects around `leaf`, each under the key `k`. */
function nest(depth: number, leaf: unknown): unknown {
  let v = leaf;
  for (let i = 0; i < depth; i += 1) v = { k: v };
  return v;
}

describe("sensitivity masks inside a resource's values", () => {
  test("a list is masked element by element, so only the marked entries are nulled", () => {
    const env = [
      { name: "DB_PASSWORD", value: "hunter2" },
      { name: "LOG_LEVEL", value: "debug" },
    ];
    expect(masked({ env }, { env: [{ value: true }, {}] })).toEqual({
      env: [
        { name: "DB_PASSWORD", value: null },
        { name: "LOG_LEVEL", value: "debug" },
      ],
    });
    expect(masked({ keys: ["s3cr3t", "public"] }, { keys: [true, false] })).toEqual({
      keys: [null, "public"],
    });
  });

  test("a mask whose shape does not match the value nulls the whole value", () => {
    expect(masked({ a: "hunter2" }, { a: [true] })).toEqual({ a: null });
    expect(masked({ a: ["hunter2"] }, { a: { x: true } })).toEqual({ a: null });
    expect(masked({ a: { x: "hunter2" } }, { a: [true] })).toEqual({ a: null });
    expect(masked({ a: "hunter2" }, { a: "yes" })).toEqual({ a: null });
  });

  test("a value nested too deeply to follow its mask is nulled, never passed through", () => {
    expect(masked(nest(40, "hunter2"), nest(40, true))).toEqual(nest(32, null));
  });
});

describe("a plan shape the scrubber does not know sends nothing", () => {
  const nestedModules = (depth: number): unknown => {
    let m: unknown = {};
    for (let i = 0; i < depth; i += 1) m = { child_modules: [m] };
    return m;
  };

  test.each([
    ["planned_values is not an object", { planned_values: "hunter2" }],
    ["prior_state is not an object", { prior_state: ["hunter2"] }],
    ["configuration is not an object", { configuration: "hunter2" }],
    ["resources is not a list", { planned_values: { root_module: { resources: {} } } }],
    ["child_modules is not a list", { planned_values: { root_module: { child_modules: {} } } }],
    ["a resource change without its change", { resource_changes: [{ address: "a.b" }] }],
    [
      "a module call that is not an object",
      { configuration: { root_module: { module_calls: { m: 1 } } } },
    ],
    ["module_calls is not an object", { configuration: { root_module: { module_calls: [] } } }],
    ["provider_config is not an object", { configuration: { provider_config: [] } }],
    ["modules nested past the limit", { planned_values: { root_module: nestedModules(40) } }],
    [
      "expressions nested past the limit",
      { configuration: { root_module: { resources: [{ expressions: nest(40, {}) }] } } },
    ],
  ])("%s", (_name, plan) => {
    expect(scrubPlanForPricing(JSON.stringify(plan))).toBeNull();
  });
});
