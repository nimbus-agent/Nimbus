// The INSTALLED monday.com connector over a monday held in memory, behind the gateway's own write
// dispatcher and executor. Invented data; `fetch` is replaced and nothing leaves the process.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createBeforeStateRunner } from "../../engine/before-state.ts";
import type { ExecutorDelegationDep } from "../../engine/executor/gate-deps.ts";
import { NO_POLICY_OVERLAY, ToolExecutor } from "../../engine/executor.ts";
import type { ConnectorDispatcher, PlannedAction } from "../../engine/types.ts";
import { createConnectorWriteDispatcher } from "../connector-write-dispatch.ts";
import type { ConnectorWriteContext } from "../connector-write-transport.ts";
import { installedConnectorsPackageRoot } from "./connector-write-registrations.ts";

type Handler = (args: unknown) => Promise<unknown>;
type Schema = { parse(input: unknown): unknown };

/** How monday answers the next mutations: as asked, not at all, or without doing anything. */
export type MutationMode = "apply" | "lost" | "ignored";

export function fakeMonday() {
  const state = {
    name: "Fix checkout",
    status: 0,
    text: "old note",
    owners: [11],
    mode: "apply" as MutationMode,
    unreadable: false,
    /** The text of every mutation sent, in order. */
    mutations: [] as string[],
  };
  const labels = [
    { id: 0, label: "Working on it", is_done: false },
    { id: 1, label: "Done", is_done: true },
  ];
  const column = (id: string) => {
    if (id === "status") {
      return {
        id,
        type: "status",
        label_id: state.status,
        label: labels[state.status]?.label,
        text: labels[state.status]?.label,
        column: { title: "Status", settings: { labels } },
      };
    }
    if (id === "people") {
      return {
        id,
        type: "people",
        text: state.owners.map((o) => `User ${String(o)}`).join(", "),
        persons_and_teams: state.owners.map((o) => ({ id: o, kind: "person" })),
        column: { title: "Owner", settings: {} },
      };
    }
    return { id, type: "text", text: state.text, column: { title: "Notes", settings: {} } };
  };
  const item = (columns: readonly string[]) => ({
    id: "555",
    name: state.name,
    state: "active",
    board: { id: "42", name: "Delivery" },
    column_values: columns.map(column),
    updates: [],
    subitems: [],
  });
  const apply = (field: string, variables: Record<string, unknown>) => {
    const value = variables["value"];
    const id = variables["columnId"];
    if (id === "name") state.name = String(value);
    else if (id === "text") state.text = String(value);
    else if (field === "change_column_value") {
      const parsed = JSON.parse(String(value)) as {
        index?: number;
        personsAndTeams?: { id: number }[];
      };
      if (id === "status") state.status = parsed.index ?? 0;
      else state.owners = (parsed.personsAndTeams ?? []).map((p) => p.id);
    }
  };
  const answer = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200 });
  const fetch = async (_url: unknown, init?: RequestInit): Promise<Response> => {
    const { query, variables } = JSON.parse(String(init?.body)) as {
      query: string;
      variables: Record<string, unknown>;
    };
    if (query.includes("mutation")) {
      const field =
        /(create_item|create_update|change_simple_column_value|change_column_value)/.exec(
          query,
        )?.[1] ?? "";
      state.mutations.push(field);
      if (state.mode === "lost") throw new Error("socket closed");
      if (state.mode === "apply") apply(field, variables);
      if (field.startsWith("create")) return answer({ [field]: { id: "900", name: "New" } });
      return answer({
        [field]: item(variables["columnId"] === "name" ? [] : [String(variables["columnId"])]),
      });
    }
    if (query.includes("groups {")) {
      return answer({
        boards: [
          {
            id: "42",
            name: "Delivery",
            groups: [{ id: "topics", title: "This week" }],
            columns: [],
          },
        ],
      });
    }
    if (state.unreadable) return new Response("no", { status: 403 });
    const asked = variables["columnIds"] as string[] | undefined;
    return answer({ items: [item(asked ?? ["status", "people", "text"])] });
  };
  return { state, fetch };
}

async function load(file: string): Promise<Record<string, (arg: unknown) => void>> {
  const path = join(installedConnectorsPackageRoot(), "connectors", "monday", "src", file);
  return (await import(pathToFileURL(path).href)) as Record<string, (arg: unknown) => void>;
}

/** Every tool of the installed connector, as the gateway runs it: schema, then the handler. */
export async function installedMondayTools(): Promise<ConnectorDispatcher> {
  const tools = new Map<string, { schema: Schema; run: Handler }>();
  const reads = await load("tools/reads.ts");
  reads["registerReadTools"]?.((name: string, _d: string, schema: Schema, run: Handler) => {
    tools.set(name, { schema, run });
  });
  const writes = await load("tools/writes.ts");
  writes["registerWriteTools"]?.({
    registerWriteTool: (name: string, _c: unknown, _d: string, schema: Schema, run: Handler) => {
      tools.set(name, { schema, run });
    },
  });
  return {
    dispatch: async (action) => {
      const id = String(action.payload?.["mcpToolId"]).replace(/^monday_(?=monday_)/, "");
      const tool = tools.get(id);
      if (tool === undefined) throw new Error(`no tool ${id}`);
      return tool.run(tool.schema.parse(action.payload?.["input"]));
    },
  };
}

export interface MondayHarnessOptions {
  /** What the owner answers, after whatever `whileAsked` does to the item. */
  readonly approve?: boolean;
  readonly whileAsked?: () => void;
  readonly withRunner?: boolean;
  /** The workflow write step's runner, which reads the owner's own actions as well. */
  readonly readsEveryOrigin?: boolean;
  /** A live delegate who approves; `whileAsked` runs while they answer. */
  readonly delegate?: boolean;
}

export function mondayHarness(connector: ConnectorDispatcher, opts: MondayHarnessOptions = {}) {
  const seen = {
    prompts: [] as string[],
    details: [] as unknown[],
    audits: [] as string[],
    egress: [] as string[],
    dispatched: [] as string[],
    calls: 0,
    delegateAsked: 0,
  };
  const delegation: ExecutorDelegationDep = {
    store: { activeDelegateFor: () => true, activeDelegateePeer: () => "peer-1" },
    isOperatorValid: () => true,
    requestRemote: async () => {
      seen.delegateAsked += 1;
      opts.whileAsked?.();
      return { kind: "answered", peerId: "peer-1", approved: true };
    },
  };
  const inner: ConnectorDispatcher = {
    dispatch: async (a: PlannedAction) => {
      seen.dispatched.push(a.type);
      return connector.dispatch(a);
    },
  };
  const dispatcher = createConnectorWriteDispatcher(inner, {
    countApiCall: () => {
      seen.calls += 1;
    },
  } as unknown as ConnectorWriteContext);
  const executor = new ToolExecutor(
    {
      requestApproval: async (prompt, details) => {
        seen.prompts.push(prompt);
        seen.details.push(details);
        opts.whileAsked?.();
        return { approved: opts.approve ?? true, answerSource: "human" as const };
      },
    },
    { recordAudit: (r) => void seen.audits.push(`${r.actionType} ${r.hitlStatus}`) },
    dispatcher,
    opts.delegate === true ? delegation : undefined,
    { append: (e) => void seen.egress.push(`${e.destination} ${e.resultStatus}`) },
    NO_POLICY_OVERLAY,
    undefined,
    {
      beforeState:
        opts.withRunner === false
          ? undefined
          : createBeforeStateRunner({ readsEveryOrigin: opts.readsEveryOrigin ?? false }),
    },
  );
  return { executor, seen };
}
