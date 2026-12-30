// A monday.com held in memory, for its INSTALLED connector (`connector-write-harness.test-helpers.ts`).
// Invented data; `fetch` is replaced and nothing leaves the process.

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
