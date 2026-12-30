// One Azure DevOps ticket held in memory, for the INSTALLED connector
// (`connector-write-harness.test-helpers.ts`). The shapes were seen at the real service; the data is
// invented, `fetch` is replaced and nothing leaves the process.

type Json = Record<string, unknown>;
type Operation = { readonly op: string; readonly path: string; readonly value: unknown };
type LongText = { text: string; format: "markdown" | "html" };

const TITLE = "System.Title";
const STATE = "System.State";
const ASSIGNED = "System.AssignedTo";
const TEXTS = {
  description: "System.Description",
  steps: "Microsoft.VSTS.TCM.ReproSteps",
} as const;

export const AZURE_ENV = {
  AZURE_DEVOPS_ORG: "contoso",
  AZURE_DEVOPS_TOKEN: ["made", "up", "access", "token"].join("-"),
} as const;

/** How the next change is answered: as asked, never, without doing anything, or refused. */
type Mode = "apply" | "lost" | "ignored" | "signed_out";

const TYPES = [
  { name: "Task", states: ["New", "Active", "Closed"], fields: [TEXTS.description] },
  { name: "Bug", states: ["New", "Closed"], fields: [TEXTS.description, TEXTS.steps] },
].map(({ name, states, fields }) => ({
  name,
  isDisabled: false,
  states: states.map((s) => ({ name: s, category: null })),
  fields: fields.map((referenceName) => ({ referenceName })),
}));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
const refused = (status: number, message: string) => json({ message, errorCode: 0 }, status);

export function fakeTickets() {
  const state = {
    revision: 8,
    type: "Task",
    title: "Fix the checkout",
    state: "New",
    assignee: { displayName: "Ada", uniqueName: "ada@example.com" } as Json | null,
    description: { text: "<p>It hangs</p>", format: "html" } as LongText | null,
    steps: null as LongText | null,
    mode: "apply" as Mode,
    unreadable: false,
    /** Every change that was sent, in order. */
    changes: [] as { readonly path: string; readonly body: unknown }[],
  };

  const ticket = (id = 7, over: Json = {}) => {
    const texts = Object.entries(TEXTS).flatMap(([key, field]) => {
      const text = state[key as keyof typeof TEXTS];
      return text === null ? [] : [{ field, ...text }];
    });
    return {
      id,
      rev: state.revision,
      fields: {
        "System.TeamProject": "Web Shop",
        "System.WorkItemType": state.type,
        [STATE]: state.state,
        [TITLE]: state.title,
        ...(state.assignee === null ? {} : { [ASSIGNED]: state.assignee }),
        "System.CommentCount": 0,
        ...Object.fromEntries(texts.map(({ field, text }) => [field, text])),
        ...over,
      },
      multilineFieldsFormat: Object.fromEntries(texts.map(({ field, format }) => [field, format])),
    };
  };

  const setText = (field: string, change: Partial<LongText>) => {
    const key = field === TEXTS.steps ? "steps" : "description";
    state[key] = { ...(state[key] ?? { text: "", format: "html" }), ...change };
  };
  const setters: Readonly<Record<string, (value: string) => void>> = {
    [TITLE]: (value) => {
      state.title = value;
    },
    [STATE]: (value) => {
      state.state = value;
    },
    [ASSIGNED]: (value) => {
      state.assignee = value === "" ? null : { displayName: value, uniqueName: value };
    },
  };
  const apply = ({ op, path, value }: Operation) => {
    if (op === "test") return;
    const field = path.slice(path.lastIndexOf("/") + 1);
    const text = String(value);
    if (path.startsWith("/multilineFieldsFormat/")) {
      setText(field, { format: text === "Markdown" ? "markdown" : "html" });
    } else if (setters[field] === undefined) setText(field, { text });
    else setters[field](text);
  };

  const patch = (operations: readonly Operation[]) => {
    const tested = operations.find(({ op }) => op === "test");
    if (tested?.value !== state.revision) {
      return refused(412, "VS403351: Test Operation for path /rev failed.");
    }
    if (state.mode === "apply") {
      operations.forEach(apply);
      state.revision += 1;
    }
    return json(ticket());
  };

  const change = (path: string, method: string, body: unknown) => {
    state.changes.push({ path, body });
    if (state.mode === "lost") throw new Error("socket closed");
    if (state.mode === "signed_out") return refused(401, "sign in");
    if (path.endsWith("/comments")) return json({ id: 91 });
    if (method === "PATCH") return patch(body as Operation[]);
    const title = (body as Operation[]).find((o) => o.path === `/fields/${TITLE}`)?.value;
    const made = state.mode === "ignored" ? "something else" : title;
    return json({ ...ticket(12, { [TITLE]: made }), rev: 1 });
  };

  const read = (path: string) => {
    if (state.unreadable) return refused(404, "TF401232: Work item 7 does not exist");
    if (path.endsWith("/workitemtypes")) return json({ value: TYPES });
    const named = /\/workitemtypes\/([^/]+)$/.exec(path)?.[1];
    if (named === undefined) return json(ticket());
    const type = TYPES.find(({ name }) => name === decodeURIComponent(named));
    return type === undefined ? refused(404, "VS402323: no such type") : json(type);
  };

  const fetch = async (url: unknown, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(url)).pathname;
    const method = init?.method ?? "GET";
    return method === "GET" ? read(path) : change(path, method, JSON.parse(String(init?.body)));
  };
  return { state, fetch };
}
