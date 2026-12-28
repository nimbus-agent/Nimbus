import { toStandardSchema } from "@mastra/core/schema";
import {
  type ConnectorWritePreviewTemplate,
  type ConnectorWriteRow,
  row,
  textField,
  withPreview,
} from "../../connectors/connector-writes/types.ts";
import type { ConnectorWriteToolSource } from "../connector-write-agent-tools.ts";
import type { ActionResult, PlannedAction } from "../types.ts";

// ---------- fixtures ----------

export const SYNC_TEMPLATE: ConnectorWritePreviewTemplate = {
  target: "{namespace}/{name}",
  summary: "Sync application {name}",
  fields: [textField("revision", "Revision", "HEAD")],
};

/** The control row: offerable (wave 2, a template), listed, schema declares every template key. */
export const SYNC = withPreview(
  row("argocd_app_sync", "argocd.app.sync", "write", 2),
  SYNC_TEMPLATE,
);
export const REFRESH = withPreview(
  row("tableau_datasource_refresh", "tableau.datasource.refresh", "write", 3),
  { target: "{id}", summary: "Refresh data source {id}", fields: [] },
);

export const SYNC_KEY = "argocd_argocd_app_sync";
export const SYNC_NAME = "argocd__argocd_app_sync";

type JsonSchemaInput = Parameters<typeof toStandardSchema>[0];

/** A listed schema as `@mastra/mcp` hands it over: a StandardSchemaWithJSON wrapper. */
export function schema(properties: Record<string, unknown>) {
  return toStandardSchema({ type: "object", properties } as JsonSchemaInput);
}

const SYNC_SCHEMA = schema({
  name: { type: "string" },
  namespace: { type: "string" },
  revision: { type: "string" },
});

export function entry(description: string, inputSchema: unknown = SYNC_SCHEMA) {
  return { description, inputSchema };
}

export type Listings = Record<string, Readonly<Record<string, unknown>> | Error | undefined>;

export type FakeSource = ConnectorWriteToolSource & {
  /** The generation every service reports unless `generations` overrides it. */
  epoch: number;
  generations: Map<string, number>;
  /** Runs inside `listServerTools`, after the call is recorded (e.g. to bump a generation). */
  onList: ((service: string) => void) | undefined;
  recheckResult: boolean | Error;
  listCalls: string[];
  recheckCalls: number;
  recheckRows: ConnectorWriteRow[];
  epochCalls: number;
  warnings: Array<{ bindings: Record<string, unknown>; msg: string }>;
};

export type FakeExecutor = {
  execute: (action: PlannedAction) => Promise<ActionResult>;
  actions: PlannedAction[];
};

export function wrapSpy() {
  const calls: Array<{ service: string; tool: string }> = [];
  return {
    calls,
    wrap: <T>(service: string, tool: string, def: T): T => {
      calls.push({ service, tool });
      return def;
    },
  };
}

type Callable = { execute?: (input: unknown, ctx?: unknown) => Promise<unknown> };

export async function call(tools: Record<string, unknown>, name: string, input: unknown) {
  const t = tools[name] as Callable | undefined;
  if (t?.execute === undefined) throw new Error(`no tool ${name}`);
  return await t.execute(input, {});
}

export const NONE: ReadonlySet<string> = new Set();

export function keys(tools: Record<string, unknown>): string[] {
  return Object.keys(tools).sort((a, b) => a.localeCompare(b));
}

/** The control listing: SYNC is listed with a schema that declares all of its template keys. */
export function argocdListing(extra: Record<string, unknown> = {}) {
  return { [SYNC_KEY]: entry("Sync an Argo CD application"), ...extra };
}

/** One test file's own state. Call it once, at the top of the file. */
export function setupConnectorWriteAgentToolsTests() {
  let nextEpoch = 1000;

  function fakeSource(rows: readonly ConnectorWriteRow[], listings: Listings): FakeSource {
    const src: FakeSource = {
      // A fresh generation per source: the drift warning set is process-wide, keyed by it.
      epoch: nextEpoch++,
      generations: new Map(),
      onList: undefined,
      recheckResult: true,
      listCalls: [],
      recheckCalls: 0,
      recheckRows: [],
      epochCalls: 0,
      warnings: [],
      offerableEnabledRows: () => rows,
      listServerTools: async (service) => {
        src.listCalls.push(service);
        src.onList?.(service);
        const l = listings[service];
        if (l instanceof Error) throw l;
        return l;
      },
      toolsEpoch: (service) => {
        src.epochCalls += 1;
        return src.generations.get(service) ?? src.epoch;
      },
      recheck: (r) => {
        src.recheckCalls += 1;
        src.recheckRows.push(r);
        if (src.recheckResult instanceof Error) throw src.recheckResult;
        return src.recheckResult;
      },
      warn: (bindings, msg) => {
        src.warnings.push({ bindings, msg });
      },
    };
    return src;
  }

  return {
    get nextEpoch() {
      return nextEpoch;
    },
    set nextEpoch(value: typeof nextEpoch) {
      nextEpoch = value;
    },
    fakeSource,
  };
}
