/** The parts of dependency-cruiser's JSON report the audit reads, and their strict parser. */

export interface CruiseDependency {
  readonly resolved: string;
  readonly couldNotResolve: boolean;
}

export interface CruiseModule {
  readonly source: string;
  readonly dependencies: readonly CruiseDependency[];
}

/** One side (`from` / `to`) of a forbidden rule, as dependency-cruiser normalizes it. */
export interface RuleSide {
  readonly path: string | null;
  readonly pathNot: string | null;
}

export interface ForbiddenRule {
  readonly name: string;
  readonly comment: string | null;
  readonly from: RuleSide;
  readonly to: RuleSide;
}

export interface CruiseViolation {
  readonly ruleName: string;
  readonly severity: string;
  readonly from: string;
  readonly to: string;
  /** For a cycle: the modules after `from`, ending back at `from`. Empty otherwise. */
  readonly cycle: readonly string[];
}

export interface EnvironmentIssue {
  readonly name: string;
  readonly description: string;
}

/** The subset of dependency-cruiser's JSON result this audit reads, validated. */
export interface CruiseResult {
  readonly modules: readonly CruiseModule[];
  readonly violations: readonly CruiseViolation[];
  readonly rules: readonly ForbiddenRule[];
  readonly environmentIssues: readonly EnvironmentIssue[];
  /** The TypeScript compiler dependency-cruiser used, e.g. `typescript@6.0.3`; null when none. */
  readonly typescript: string | null;
}

export class CruiseOutputError extends Error {
  constructor(message: string) {
    super(`dependency-cruiser output is not the shape this audit reads: ${message}`);
    this.name = "CruiseOutputError";
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function arrayAt(record: Record<string, unknown>, key: string, where: string): unknown[] {
  const value = record[key];
  if (!Array.isArray(value)) throw new CruiseOutputError(`${where}.${key} is not an array`);
  return value;
}

function recordAt(
  record: Record<string, unknown>,
  key: string,
  where: string,
): Record<string, unknown> {
  const value = record[key];
  if (!isRecord(value)) throw new CruiseOutputError(`${where}.${key} is not an object`);
  return value;
}

function stringAt(record: Record<string, unknown>, key: string, where: string): string {
  const value = record[key];
  if (typeof value !== "string") throw new CruiseOutputError(`${where}.${key} is not a string`);
  return value;
}

function optionalString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === "string" ? value : null;
}

function parseModule(raw: unknown, i: number): CruiseModule {
  const where = `modules[${i}]`;
  if (!isRecord(raw)) throw new CruiseOutputError(`${where} is not an object`);
  const dependencies = arrayAt(raw, "dependencies", where).map((dep, j): CruiseDependency => {
    const at = `${where}.dependencies[${j}]`;
    if (!isRecord(dep)) throw new CruiseOutputError(`${at} is not an object`);
    return {
      resolved: stringAt(dep, "resolved", at),
      couldNotResolve: dep["couldNotResolve"] === true,
    };
  });
  return { source: stringAt(raw, "source", where), dependencies };
}

function parseRuleSide(rule: Record<string, unknown>, key: "from" | "to", where: string): RuleSide {
  const side = rule[key];
  if (side === undefined) return { path: null, pathNot: null };
  if (!isRecord(side)) throw new CruiseOutputError(`${where}.${key} is not an object`);
  return { path: optionalString(side, "path"), pathNot: optionalString(side, "pathNot") };
}

function parseViolation(raw: unknown, i: number): CruiseViolation {
  const where = `summary.violations[${i}]`;
  if (!isRecord(raw)) throw new CruiseOutputError(`${where} is not an object`);
  const rule = recordAt(raw, "rule", where);
  const cycle = Array.isArray(raw["cycle"]) ? raw["cycle"] : [];
  return {
    ruleName: stringAt(rule, "name", `${where}.rule`),
    severity: stringAt(rule, "severity", `${where}.rule`),
    from: stringAt(raw, "from", where),
    to: stringAt(raw, "to", where),
    cycle: cycle.map((hop, j) => {
      if (!isRecord(hop)) throw new CruiseOutputError(`${where}.cycle[${j}] is not an object`);
      return stringAt(hop, "name", `${where}.cycle[${j}]`);
    }),
  };
}

/** Validate dependency-cruiser's `--output-type json` result down to what this audit reads. */
export function parseCruiseResult(raw: unknown): CruiseResult {
  if (!isRecord(raw)) throw new CruiseOutputError("the top level is not an object");
  const summary = recordAt(raw, "summary", "result");
  const ruleSet = recordAt(summary, "ruleSetUsed", "summary");
  const forbidden = Array.isArray(ruleSet["forbidden"]) ? ruleSet["forbidden"] : [];
  const environment = recordAt(summary, "environment", "summary");
  const issues = Array.isArray(environment["issues"]) ? environment["issues"] : [];
  const transpilers = arrayAt(environment, "transpilersFound", "summary.environment");

  const typescript = transpilers.find(
    (t): t is Record<string, unknown> => isRecord(t) && t["name"] === "typescript",
  );

  return {
    modules: arrayAt(raw, "modules", "result").map(parseModule),
    violations: arrayAt(summary, "violations", "summary").map(parseViolation),
    rules: forbidden.map((rule, i): ForbiddenRule => {
      const where = `summary.ruleSetUsed.forbidden[${i}]`;
      if (!isRecord(rule)) throw new CruiseOutputError(`${where} is not an object`);
      return {
        name: stringAt(rule, "name", where),
        comment: optionalString(rule, "comment"),
        from: parseRuleSide(rule, "from", where),
        to: parseRuleSide(rule, "to", where),
      };
    }),
    environmentIssues: issues.map((issue, i): EnvironmentIssue => {
      const where = `summary.environment.issues[${i}]`;
      if (!isRecord(issue)) throw new CruiseOutputError(`${where} is not an object`);
      return {
        name: stringAt(issue, "name", where),
        description: optionalString(issue, "description") ?? "",
      };
    }),
    typescript:
      typescript !== undefined && typescript["available"] === true
        ? (optionalString(typescript, "currentVersion") ?? "typescript")
        : null,
  };
}
