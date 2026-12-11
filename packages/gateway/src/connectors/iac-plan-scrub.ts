/**
 * Phase 8 S5c: the copy of a settled Terraform plan JSON that the sandboxed Infracost child may read.
 *
 * Pure. Everything is ALLOWLISTED, so a field Terraform adds later is dropped rather than passed on:
 * - top level: `format_version`, `terraform_version`, `planned_values`, `resource_changes`,
 *   `prior_state`, `configuration` (so `variables`, `output_changes`, `checks` and the rest go);
 * - `planned_values` and `prior_state.values`: `root_module` only (outputs go); every module's
 *   `resources[].values` is masked by its `sensitive_values`, recursively through `child_modules`;
 * - `resource_changes[]`: identity fields and `change`, itself allowlisted, with `before`/`after`
 *   masked by `before_sensitive`/`after_sensitive` (`generated_config`, `importing` and identities go);
 * - `configuration`: `root_module` → `resources` and `module_calls` with structural fields and
 *   `references`-only `expressions` (every `constant_value` goes whole; module `source` goes), plus
 *   `provider_config` reduced to each provider's identity and a validated `region`/`zone` literal (a `var.`
 *   region resolved from the plan's variables here), which Infracost needs to price a resource with no ARN.
 *
 * A mask of `true` nulls a value; a mask that does not match the value's shape nulls it too (fail
 * closed as sensitive). Any unexpected structure returns `null`, and the caller then sends nothing.
 * Stated bound: non-sensitive attributes and the plan's topology still reach Infracost.
 */

const MAX_DEPTH = 32;

type Obj = Record<string, unknown>;

class ScrubRefused extends Error {}

function isObj(v: unknown): v is Obj {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function refuse(): never {
  throw new ScrubRefused();
}

/** Own-property copy of the listed keys that are present (`Object.fromEntries` defines, never sets). */
function pick(o: Obj, keys: readonly string[], map?: (k: string, v: unknown) => unknown): Obj {
  const entries: Array<[string, unknown]> = [];
  for (const k of keys) {
    if (!Object.hasOwn(o, k)) continue;
    const v = o[k];
    entries.push([k, map === undefined ? v : map(k, v)]);
  }
  return Object.fromEntries(entries);
}

/** Applies a Terraform sensitivity mask to `value`. Never refuses: an odd mask nulls the value. */
function applyMask(value: unknown, mask: unknown, depth: number): unknown {
  if (mask === true) return null;
  if (mask === undefined || mask === false) return value;
  if (value === null || value === undefined) return value;
  if (depth >= MAX_DEPTH) return null;
  if (Array.isArray(mask) && Array.isArray(value)) {
    return value.map((v, i) => applyMask(v, mask[i], depth + 1));
  }
  if (isObj(mask) && isObj(value)) {
    return Object.fromEntries(
      Object.keys(value).map((k) => [
        k,
        applyMask(value[k], Object.hasOwn(mask, k) ? mask[k] : undefined, depth + 1),
      ]),
    );
  }
  return null;
}

function arrayOfObjects(v: unknown): Obj[] {
  if (!Array.isArray(v)) refuse();
  return v.map((e) => (isObj(e) ? e : refuse()));
}

const STATE_RESOURCE_KEYS = [
  "address",
  "mode",
  "type",
  "name",
  "index",
  "provider_name",
  "schema_version",
] as const;

/** A `planned_values` / `prior_state.values` module: `address`, masked `resources`, `child_modules`. */
function stateModule(mod: unknown, depth: number): Obj {
  if (!isObj(mod) || depth > MAX_DEPTH) refuse();
  return pick(mod, ["address", "resources", "child_modules"], (k, v) => {
    if (k === "address") return v;
    if (k === "resources") {
      return arrayOfObjects(v).map((r) => ({
        ...pick(r, STATE_RESOURCE_KEYS),
        ...(Object.hasOwn(r, "values")
          ? { values: applyMask(r["values"], r["sensitive_values"], 0) }
          : {}),
      }));
    }
    if (!Array.isArray(v)) refuse();
    return v.map((c) => stateModule(c, depth + 1));
  });
}

/** `{ root_module }` only, the module masked. */
function stateValues(v: unknown): Obj {
  if (!isObj(v)) refuse();
  return pick(v, ["root_module"], (_k, m) => stateModule(m, 0));
}

const CHANGE_KEYS = [
  "actions",
  "before",
  "after",
  "after_unknown",
  "before_sensitive",
  "after_sensitive",
] as const;

function resourceChange(rc: Obj): Obj {
  const change = rc["change"];
  if (!isObj(change)) refuse();
  const kept = pick(rc, [
    "address",
    "module_address",
    "mode",
    "type",
    "name",
    "index",
    "provider_name",
  ]);
  const c = pick(change, CHANGE_KEYS, (k, v) => {
    if (k === "before") return applyMask(v, change["before_sensitive"], 0);
    if (k === "after") return applyMask(v, change["after_sensitive"], 0);
    return v;
  });
  return { ...kept, change: c };
}

/** Keeps only string-array `references`, recursing through nested blocks; drops every literal. */
function scrubExpressions(v: unknown, depth: number): unknown {
  if (depth > MAX_DEPTH) refuse();
  if (Array.isArray(v)) {
    return v
      .filter((e) => e !== null && typeof e === "object")
      .map((e) => scrubExpressions(e, depth + 1));
  }
  if (!isObj(v)) return {};
  const entries: Array<[string, unknown]> = [];
  for (const k of Object.keys(v)) {
    const val = v[k];
    if (k === "constant_value") continue;
    if (k === "references") {
      if (Array.isArray(val) && val.every((r) => typeof r === "string")) entries.push([k, val]);
      continue;
    }
    if (val !== null && typeof val === "object")
      entries.push([k, scrubExpressions(val, depth + 1)]);
  }
  return Object.fromEntries(entries);
}

const CONFIG_RESOURCE_KEYS = [
  "address",
  "mode",
  "type",
  "name",
  "provider_config_key",
  "schema_version",
] as const;

/** A `configuration` module: `resources` and `module_calls`, structure and references only. */
function configModule(mod: unknown, depth: number): Obj {
  if (!isObj(mod) || depth > MAX_DEPTH) refuse();
  return pick(mod, ["resources", "module_calls"], (k, v) => {
    if (k === "resources") {
      return arrayOfObjects(v).map((r) => ({
        ...pick(r, CONFIG_RESOURCE_KEYS),
        ...(Object.hasOwn(r, "expressions")
          ? { expressions: scrubExpressions(r["expressions"], 0) }
          : {}),
      }));
    }
    if (!isObj(v)) refuse();
    return Object.fromEntries(
      Object.keys(v).map((name) => {
        const call = v[name];
        if (!isObj(call)) refuse();
        return [
          name,
          pick(call, ["expressions", "module"], (ck, cv) =>
            ck === "expressions" ? scrubExpressions(cv, 0) : configModule(cv, depth + 1),
          ),
        ];
      }),
    );
  });
}

// A region or zone name: lower-case words joined by `-` (`eu-west-1`, `europe-west1-b`). Nothing else is kept.
const REGION_RE = /^[a-z]{2,}(?:-[a-z0-9]+){1,4}$/;
const REGION_KEYS = ["region", "zone"] as const;
const IDENT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const FULL_NAME_RE = /^[A-Za-z0-9._/-]{1,200}$/;

/** A region literal, or a `var.<name>` reference resolved from the plan's own variables; else nothing. */
function regionValue(expr: unknown, variables: unknown): string | undefined {
  if (!isObj(expr)) return undefined;
  const literal = expr["constant_value"];
  if (typeof literal === "string") return REGION_RE.test(literal) ? literal : undefined;
  const refs = expr["references"];
  const ref = Array.isArray(refs) ? refs[0] : undefined;
  if (typeof ref !== "string" || !ref.startsWith("var.") || !isObj(variables)) return undefined;
  const name = ref.slice(4);
  const entry = Object.hasOwn(variables, name) ? variables[name] : undefined;
  const value = isObj(entry) ? entry["value"] : undefined;
  return typeof value === "string" && REGION_RE.test(value) ? value : undefined;
}

/** The identity fields of a provider block that pass their shape check. */
function providerIdent(p: Obj): Array<[string, unknown]> {
  const ident: Array<[string, unknown]> = [];
  for (const k of ["name", "alias", "module_address"] as const) {
    const x = p[k];
    if (typeof x === "string" && (k === "module_address" ? FULL_NAME_RE : IDENT_RE).test(x))
      ident.push([k, x]);
  }
  const fullName = p["full_name"];
  if (typeof fullName === "string" && FULL_NAME_RE.test(fullName))
    ident.push(["full_name", fullName]);
  return ident;
}

/** One provider: identity plus its validated `region`/`zone` literals. */
function providerEntry(p: Obj, variables: unknown): Obj {
  // A `var.` reference names a variable of the provider's OWN module; only root variables are in the plan.
  const scope =
    typeof p["module_address"] === "string" && p["module_address"] !== "" ? undefined : variables;
  const exprs = isObj(p["expressions"]) ? p["expressions"] : {};
  const kept: Array<[string, unknown]> = [];
  for (const rk of REGION_KEYS) {
    const value = Object.hasOwn(exprs, rk) ? regionValue(exprs[rk], scope) : undefined;
    if (value !== undefined) kept.push([rk, { constant_value: value }]);
  }
  return { ...Object.fromEntries(providerIdent(p)), expressions: Object.fromEntries(kept) };
}

/**
 * `configuration.provider_config`, reduced to what Infracost reads to price a resource with no ARN: each provider's
 * identity and its `region` or `zone` as a validated literal. A `var.` region is resolved here, on the gateway side,
 * so the variables block never leaves. Every other expression (credentials, endpoints) is dropped.
 */
function providerConfig(v: unknown, variables: unknown): Obj {
  if (!isObj(v)) refuse();
  return Object.fromEntries(
    Object.keys(v).map((key) => {
      const p = v[key];
      return [key, isObj(p) ? providerEntry(p, variables) : { expressions: {} }];
    }),
  );
}

function scrubRoot(root: Obj): Obj {
  return pick(
    root,
    [
      "format_version",
      "terraform_version",
      "planned_values",
      "resource_changes",
      "prior_state",
      "configuration",
    ],
    (k, v) => {
      switch (k) {
        case "planned_values":
          return stateValues(v);
        case "prior_state":
          if (!isObj(v)) refuse();
          return pick(v, ["format_version", "terraform_version", "values"], (pk, pv) =>
            pk === "values" ? stateValues(pv) : pv,
          );
        case "resource_changes":
          return arrayOfObjects(v).map(resourceChange);
        case "configuration":
          if (!isObj(v)) refuse();
          return pick(v, ["provider_config", "root_module"], (ck, cv) =>
            ck === "root_module" ? configModule(cv, 0) : providerConfig(cv, root["variables"]),
          );
        default:
          return v;
      }
    },
  );
}

/** The scrubbed plan JSON, or `null` when the input is not a plan shape this scrubber knows. */
export function scrubPlanForPricing(planJson: string): string | null {
  try {
    const root: unknown = JSON.parse(planJson);
    if (!isObj(root)) return null;
    return JSON.stringify(scrubRoot(root));
  } catch {
    return null;
  }
}
