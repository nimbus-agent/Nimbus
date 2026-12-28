import type { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { DEFAULT_MCP_SINK_CONFIG } from "../../config/mcp-sink-toml.ts";
import type { AgentProposer } from "../../engine/types.ts";
import { openMigratedMemoryDb } from "../../index/migrated-db-template.ts";
import { resolveCaptureCapability } from "../../mcp-sink/capture-capability.ts";
import type { CaptureGateDeps } from "../../mcp-sink/capture-gate.ts";
import { CaptureAttemptLimiter, CaptureRefusalCounter } from "../../mcp-sink/capture-rate-limit.ts";
import { CaptureStore } from "../../mcp-sink/capture-store.ts";
import type { EnforcedPolicy } from "../../policy/policy-gate.ts";
import { classifyViaApprovedDoor } from "../approved-door.test-helpers.ts";
import type { CaptureRpcCtx } from "../capture-rpc.ts";

/** The gateway-set proposer the act door puts on every accepted action, from the stored row. */
export function proposerFrom(p: {
  captureId: string;
  clientLabel: string | null;
  createdAt: number;
  expiresAt: number;
  summary: string;
}): AgentProposer {
  return {
    door: "agent",
    captureId: p.captureId,
    label: p.clientLabel,
    labelSource: "declared",
    summary: p.summary,
    createdAt: p.createdAt,
    expiresAt: p.expiresAt,
  };
}

// ---------- B1 on the act door: the real table, real classifier, real destination check ----------

/** The 11 proposable B1 types (slack.message.post routes to slack_message_post), with clean input. */
export const B1_PROPOSABLE: ReadonlyArray<[string, Record<string, unknown>]> = [
  ["slack.message.post", { channel: "C9999ZZZZ", text: "hi" }],
  ["teams.message.post", { teamId: "t", channelId: "19:other@thread.tacv2", body: "hi" }],
  ["teams.message.postChat", { chatId: "19:other@thread.v2", body: "hi" }],
  ["discord.message.post", { channelId: "123456789012345678", content: "hi" }],
  ["github.issue.comment.create", { owner: "o", repo: "r", issueNumber: 42, body: "LGTM" }],
  ["gitlab.issue.note.create", { projectPath: "g/r", issueIid: 7, body: "note" }],
  ["gitlab.mr.note.create", { projectPath: "g/r", mergeRequestIid: 9, body: "note" }],
  ["jira.comment.add", { issueKey: "NIM-1", body: "comment" }],
  ["linear.comment.create", { issueId: "u", body: "comment" }],
  ["notion.comment.create", { pageId: "ffff", text: "comment" }],
  ["confluence.comment.add", { pageId: "123", storageHtml: "<p>c</p>" }],
];

/** Whether a door with every row approved would accept the type (AD3b: no per-type MCP table). */
export const isProposable = (t: string): boolean =>
  classifyViaApprovedDoor(t).kind === "proposable";

export function boundPolicy(channels: readonly string[]): EnforcedPolicy {
  return {
    capabilitiesDisabled: new Set<string>(),
    chatops: {
      channels: new Map(
        channels.map((c) => [c, { namespace: "ns", unmapped: "refuse", notify: [] }]),
      ),
      ownership: new Map(),
    },
  } as unknown as EnforcedPolicy;
}

// ---- B2: the issue writes on the act door (plan Task 4b, R8; OR-B2-2/3/4) --------------------

/** The 12 proposable B2 types, with clean input. */
export const B2_PROPOSABLE: ReadonlyArray<[string, Record<string, unknown>]> = [
  ["github.issue.create", { owner: "o", repo: "r", title: "Bug", body: "Steps" }],
  ["github.issue.labels.add", { owner: "o", repo: "r", issueNumber: 42, labels: ["bug"] }],
  ["github.issue.assignees.add", { owner: "o", repo: "r", issueNumber: 42, assignees: ["alice"] }],
  ["github.issue.state.set", { owner: "o", repo: "r", issueNumber: 42, state: "closed" }],
  ["gitlab.issue.create", { projectPath: "g/r", title: "Bug", labels: ["bug"] }],
  ["gitlab.issue.labels.add", { projectPath: "g/r", issueIid: 7, labels: ["prio:high"] }],
  ["gitlab.issue.assignees.add", { projectPath: "g/r", issueIid: 7, assigneeUsernames: ["bob"] }],
  ["gitlab.issue.state.set", { projectPath: "g/r", issueIid: 7, stateEvent: "close" }],
  ["jira.issue.create", { projectKey: "NIM", summary: "Bug" }],
  ["jira.issue.update", { issueKey: "NIM-1", summary: "New" }],
  ["linear.issue.create", { teamId: "t", title: "Bug", assigneeId: "user-1" }],
  ["linear.issue.update", { issueId: "i", title: "New" }],
];

/** C2: the four proposable branch, pull request and merge request creates, with clean input. */
export const C2_PROPOSABLE: ReadonlyArray<[string, Record<string, unknown>]> = [
  ["github.branch.create", { owner: "o", repo: "r", branch: "fix/x", fromRef: "main" }],
  [
    "github.pr.create",
    { owner: "o", repo: "r", head: "fix/x", base: "main", title: "Fix", body: "Why", draft: true },
  ],
  ["gitlab.branch.create", { projectPath: "g/r", branch: "fix/x", fromRef: "main" }],
  [
    "gitlab.mr.create",
    { projectPath: "g/r", sourceBranch: "fix/x", targetBranch: "main", title: "Fix" },
  ],
];

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupCaptureRpcTests() {
  let db: Database;

  let ctx: CaptureRpcCtx;

  beforeEach(() => {
    db = openMigratedMemoryDb();
    let seq = 0;
    const gate: CaptureGateDeps = {
      db,
      store: new CaptureStore(db),
      capability: () =>
        resolveCaptureCapability(
          { ok: true, config: { ...DEFAULT_MCP_SINK_CONFIG, enabled: true } },
          { capabilitiesDisabled: new Set() },
        ),
      limiter: new CaptureAttemptLimiter(),
      refusals: new CaptureRefusalCounter(),
      newId: () => `cap_${String(++seq).padStart(32, "0")}`,
      now: () => 1_000,
      actionDestinationRefusal: () => undefined,
    };
    ctx = { gate };
  });

  afterEach(() => db.close());

  return {
    get db() {
      return db;
    },
    set db(value: typeof db) {
      db = value;
    },
    get ctx() {
      return ctx;
    },
  };
}
