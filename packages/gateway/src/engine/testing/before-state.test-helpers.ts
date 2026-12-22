import {
  type BeforeStateGuard,
  type BeforeStateReader,
  type ConnectorWriteRow,
  row,
  withBefore,
  withPreview,
} from "../../connectors/connector-writes/types.ts";
import {
  type BeforeReadOps,
  type BeforeStateRunnerOptions,
  WAVE4_BEFORE_REFUSAL,
} from "../before-state.ts";
import type { PlannedAction } from "../types.ts";

export const REPLY_MARK = "BEFORE-REPLY-MARKER-7f3a";

export const READER: BeforeStateReader = {
  tool: "jira_issue_get",
  argKeys: ["issueKey"],
  args: (input) => ({ issueKey: input["issueKey"] }),
  select: (reply) => {
    const r = reply as { summary?: unknown };
    return [{ label: "Summary", value: String(r.summary) }];
  },
};

export function rowWith(reader: BeforeStateReader, wave: 2 | 3 | 4 = 2): ConnectorWriteRow {
  return withBefore(
    withPreview(row("jira_issue_update", "jira.issue.update", "mesh", wave), {
      target: "{issueKey}",
      summary: "Update {issueKey}",
      fields: [{ key: "summary", label: "Summary", kind: "text" }],
    }),
    reader,
  );
}

export const WRITE: PlannedAction = {
  type: "jira.issue.update",
  origin: "model",
  payload: { mcpToolId: "jira_jira_issue_update", input: { issueKey: "NIM-1", summary: "new" } },
};

/** Timers the test fires by hand; `active` is what is still scheduled. */
export function manualTimers() {
  const active = new Map<number, () => void>();
  let next = 1;
  return {
    active,
    fire(): void {
      for (const [h, fn] of [...active]) {
        active.delete(h);
        fn();
      }
    },
    timers: {
      set: (fn: () => void): unknown => {
        const h = next++;
        active.set(h, fn);
        return h;
      },
      clear: (h: unknown): void => {
        active.delete(h as number);
      },
    } satisfies NonNullable<BeforeStateRunnerOptions["timers"]>,
  };
}

export function opsReturning(reply: unknown, seen: PlannedAction[] = []): BeforeReadOps {
  return {
    gate: async (a) => {
      seen.push(a);
      return "proceed";
    },
    dispatch: async () => reply,
  };
}

// ---- B2a: two reads, one budget --------------------------------------------------------------

/** A fake clock: `advance(ms)` fires every timer whose deadline has passed; `set` calls counted. */
export function fakeClock() {
  let now = 0;
  let next = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const counts = { set: 0, clear: 0 };
  return {
    counts,
    pending,
    advance(ms: number): void {
      now += ms;
      for (const [h, t] of [...pending]) {
        if (t.at <= now) {
          pending.delete(h);
          t.fn();
        }
      }
    },
    timers: {
      set: (fn: () => void, ms: number): unknown => {
        counts.set += 1;
        const h = next++;
        pending.set(h, { at: now + ms, fn });
        return h;
      },
      clear: (h: unknown): void => {
        counts.clear += 1;
        pending.delete(h as number);
      },
    } satisfies NonNullable<BeforeStateRunnerOptions["timers"]>,
  };
}

export function deferred<T>() {
  let resolve: (v: T) => void = () => {};
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const TRANSITION_PREVIEW = {
  target: "{issueKey}",
  summary: "Move {issueKey} through {transitionId}",
  fields: [
    { key: "transitionId", label: "Transition id", kind: "text" as const },
    { key: "expand", label: "Expand", kind: "text" as const },
  ],
};

interface TwoReadSeen {
  firstArgs: unknown[];
  alsoArgs: unknown[];
  selectCalls: Array<{ reply: unknown; picked: Readonly<Record<string, unknown>>; also: unknown }>;
}

/** A synthetic two-read reader: the transitions list (needs transitionId), then the issue. */
export function twoReadReader(
  seen: TwoReadSeen,
  over: Partial<BeforeStateReader> = {},
): BeforeStateReader {
  return {
    tool: "jira_issue_transitions_list",
    argKeys: ["issueKey", "transitionId"],
    args: (input) => {
      seen.firstArgs.push({ ...input });
      return { issueKey: input["issueKey"] };
    },
    also: {
      tool: "jira_issue_get",
      argKeys: ["issueKey", "expand"],
      args: (input) => {
        seen.alsoArgs.push({ ...input });
        return { issueKey: input["issueKey"] };
      },
    },
    select: (reply, picked, also) => {
      seen.selectCalls.push({ reply, picked, also });
      const r = reply as { to?: unknown };
      const a = also as { status?: unknown };
      return [
        { label: "From", value: String(a.status) },
        { label: "To", value: `${String(r.to)} via ${String(picked["transitionId"])}` },
      ];
    },
    ...over,
  };
}

export function transitionRow(reader: BeforeStateReader): ConnectorWriteRow {
  return withBefore(
    withPreview(
      row("jira_issue_transition", "jira.issue.transition", "mesh", 2),
      TRANSITION_PREVIEW,
    ),
    reader,
  );
}

export const TRANSITION: PlannedAction = {
  type: "jira.issue.transition",
  origin: "model",
  payload: {
    mcpToolId: "jira_jira_issue_transition",
    input: { issueKey: "NIM-1", transitionId: "31", comment: "MODEL-ONLY" },
  },
};

export const newSeen = (): TwoReadSeen => ({ firstArgs: [], alsoArgs: [], selectCalls: [] });

export type GateAnswer = Awaited<ReturnType<BeforeReadOps["gate"]>>;

/** Ops whose dispatch answers by tool key; a function answer is called (it may throw). */
export function opsByTool(
  answers: Record<string, unknown>,
  gated: PlannedAction[] = [],
  gateAnswer: (a: PlannedAction) => GateAnswer = () => "proceed",
): BeforeReadOps {
  return {
    gate: async (a) => {
      gated.push(a);
      return gateAnswer(a);
    },
    dispatch: async (a) => {
      const answer = answers[String(a.payload?.["mcpToolId"])];
      return typeof answer === "function" ? (answer as () => unknown)() : answer;
    },
  };
}

export const READS_OK: Record<string, unknown> = {
  jira_jira_issue_transitions_list: { to: "Done" },
  jira_jira_issue_get: { status: "In Progress" },
};

export const throwing = (msg: string) => (): never => {
  throw new Error(msg);
};

// ---- B2a: the before-state guard -------------------------------------------------------------

export const GUARD_REASON = "the model cannot move this issue; ask the owner";

/** A guard that applies when `transitionId` is set and allows when `allows` says so. */
export function guarded(
  allows: BeforeStateGuard["allows"],
  over: Partial<BeforeStateReader> = {},
  appliesTo: BeforeStateGuard["appliesTo"] = (p) => p["transitionId"] !== undefined,
): ConnectorWriteRow {
  return transitionRow({
    ...twoReadReader(newSeen()),
    guard: { reason: GUARD_REASON, appliesTo, allows },
    ...over,
  });
}

export const REFUSED = { status: "refused", reason: GUARD_REASON } as const;

// ---- B2: the real rows (the Linear assignee guard, the Jira transition's two reads) ----------

export const mcpReply = (data: unknown) => ({
  content: [{ type: "text", text: JSON.stringify(data) }],
});

// ---- B3: the guard context (R11) ---------------------------------------------------------------

export const KB_CTX = {
  kb: {
    notion: { databaseId: "0123abcd0123abcd0123abcd0123abcd" },
    confluence: { spaceKey: "KB", parentPageId: "4242" },
  },
};

// ---- D1: the Wave 4 fail-closed rule ------------------------------------------------------

export const W4_REFUSED = { status: "refused", reason: WAVE4_BEFORE_REFUSAL } as const;
