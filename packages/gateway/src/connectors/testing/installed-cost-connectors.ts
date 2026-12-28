// The Datadog, CloudHealth and Flexera budget and status writes of the INSTALLED connectors package
// (0.36.0), run over a budget held in memory: the reply a before-state reader gets is the connector's
// own projection, and an undo has to pass the connector's own schema and refusals. No network, and
// no consent kit: the registrar here only collects what is registered.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { installedConnectorsPackageRoot } from "./connector-write-registrations.ts";

type Raw = Record<string, unknown>;
type Fn = (...args: unknown[]) => unknown;

interface Registered {
  readonly schema: { parse(input: unknown): unknown };
  readonly refuseBefore: ((input: unknown) => string | undefined) | undefined;
  readonly run: (input: unknown) => Promise<unknown>;
}

/** One vendor object, and the installed connector's tools over it. */
export interface InstalledCost {
  /** The object as the vendor stores it now. */
  readonly stored: () => unknown;
  /** What the connector's `_get` tool answers now. */
  readonly reply: () => unknown;
  /** Runs one write as the connector does: schema, refusal, then the change. Throws when refused. */
  readonly write: (tool: string, input: unknown) => Promise<void>;
}

/** The time every installed tool here is told: a day in January 2027. */
export const NOW = Date.UTC(2027, 0, 10);

async function load(connector: string, file: string): Promise<Record<string, Fn>> {
  const path = join(installedConnectorsPackageRoot(), "connectors", connector, "src", file);
  return (await import(pathToFileURL(path).href)) as Record<string, Fn>;
}

function call(module: Record<string, Fn>, name: string, ...args: unknown[]): unknown {
  const fn = module[name];
  if (typeof fn !== "function") throw new Error(`the installed connector has no ${name}`);
  return fn(...args);
}

/** A registrar that keeps the tools, and what runs one of them. */
function collector() {
  const tools = new Map<string, Registered>();
  const registerWriteTool = (
    name: string,
    cfg: { refuseBefore?: Registered["refuseBefore"] },
    _description: string,
    schema: Registered["schema"],
    run: Registered["run"],
  ) => {
    tools.set(name, { schema, refuseBefore: cfg.refuseBefore, run });
  };
  const write = async (name: string, input: unknown) => {
    const tool = tools.get(name);
    if (tool === undefined) throw new Error(`the installed connector has no tool ${name}`);
    const args = tool.schema.parse(input);
    const refusal = tool.refuseBefore?.(args);
    if (refusal !== undefined) throw new Error(refusal);
    await tool.run(args);
  };
  return { registerWriteTool, write };
}

const now = () => NOW;

export async function installedDatadog(initial: Raw): Promise<InstalledCost> {
  let raw = structuredClone(initial);
  const [writes, budget] = await Promise.all([
    load("datadog", "tools/budget-writes.ts"),
    load("datadog", "budget.ts"),
  ]);
  const { registerWriteTool, write } = collector();
  const client = {
    get: async () => ({ data: structuredClone(raw) }),
    post: async () => ({ data: { attributes: { valid: true } } }),
    send: async (_method: string, _path: string, body: { data: Raw }) => {
      raw = structuredClone(body.data);
      return { data: structuredClone(raw) };
    },
  };
  call(writes, "registerBudgetWrites", { registerWriteTool, client, now });
  return {
    stored: () => raw,
    reply: () => call(budget, "datadogBudget", raw, undefined, NOW),
    write,
  };
}

/** CloudHealth takes a GraphQL document, so the change is applied from the input the tool builds. */
export async function installedCloudhealth(initial: Raw): Promise<InstalledCost> {
  let raw = structuredClone(initial);
  const [writes, body, budget] = await Promise.all([
    load("cloudhealth", "tools/budget-writes.ts"),
    load("cloudhealth", "budget-body.ts"),
    load("cloudhealth", "budget.ts"),
  ]);
  const { registerWriteTool, write } = collector();
  let args: unknown;
  const client = {
    query: async () => ({ node: { __typename: "Budget", ...structuredClone(raw) } }),
    mutate: async () => {
      const input = call(body, "updateInput", raw, args) as Raw;
      const set = Object.entries(input).filter(([, v]) => v !== undefined);
      raw = JSON.parse(JSON.stringify({ ...raw, ...Object.fromEntries(set) })) as Raw;
      return { updateBudget: structuredClone(raw) };
    },
  };
  call(writes, "registerBudgetWrites", { registerWriteTool, client, now });
  return {
    stored: () => raw,
    reply: () => call(budget, "cloudhealthBudget", raw, NOW),
    write: async (tool, input) => {
      args = input;
      await write(tool, input);
    },
  };
}

export async function installedAnomalyReply(raw: Raw): Promise<unknown> {
  return call(await load("cloudhealth", "anomaly.ts"), "cloudhealthAnomaly", raw);
}

export async function installedFlexeraBudget(initial: Raw): Promise<InstalledCost> {
  let raw = structuredClone(initial);
  const [writes, budget] = await Promise.all([
    load("flexera", "tools/budget-writes.ts"),
    load("flexera", "budget.ts"),
  ]);
  const { registerWriteTool, write } = collector();
  const client = {
    read: async () => ({ status: 200, data: structuredClone(raw) }),
    write: async (request: { body: Raw }) => {
      raw = { id: raw["id"], ...structuredClone(request.body) };
      return { status: 200, data: undefined };
    },
  };
  call(writes, "registerBudgetWrites", { registerWriteTool, client });
  return {
    stored: () => raw,
    reply: () => call(budget, "flexeraBudget", raw, "USD", NOW),
    write,
  };
}

export async function installedFlexeraRecommendation(initial: Raw): Promise<InstalledCost> {
  let raw = structuredClone(initial);
  const [tools, recommendation] = await Promise.all([
    load("flexera", "tools/recommendations.ts"),
    load("flexera", "recommendation.ts"),
  ]);
  const { registerWriteTool, write } = collector();
  const client = {
    read: async () => ({ status: 200, data: { values: [structuredClone(raw)] } }),
    write: async ({ body }: { body: Raw }) => {
      const { snoozedTargetDate: _date, statusReason: _reason, ...kept } = raw;
      raw = { ...kept, ...structuredClone(body) };
      return { status: 200, data: undefined };
    },
  };
  call(tools, "registerRecommendationWrite", { registerWriteTool, client, now });
  return {
    stored: () => raw,
    reply: () => call(recommendation, "flexeraRecommendation", raw),
    write,
  };
}
