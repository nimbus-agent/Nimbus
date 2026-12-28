/**
 * Agent door AD3a-2a (invariant I58), end to end: the owner's per-door approval list decides what an
 * outside agent can propose, and since AD3b nothing else (the one-release window for what the earlier door accepted is over).
 *
 * Everything between the agent's `capture.submit` and the connector call is the PRODUCTION chain: the
 * real dispatch entry (`tryDispatchPhase4Rpc`), the real capture gate and store over migrated SQLite,
 * the real agent door (`createAgentDoor`, injected exactly as `platform/assemble/capture-door-boot.ts`
 * injects it), a real
 * `ConsentCoordinatorImpl` whose "owner connection" answers `consent.request` notifications, a real
 * `ToolExecutor` (via `buildActDeps`), the real egress ledger and audit chain. Only the connector side
 * is fake: a mesh listing and a dispatcher. No model, no router, no embedding runtime.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { removeDoorApprovals } from "../../../src/connectors/connector-writes/door-approval-store.ts";
import {
  FORMERLY_PROPOSABLE,
  FORMERLY_PROPOSABLE_MAIL_SENDS,
} from "../../../src/connectors/connector-writes/formerly-proposable.test-helpers.ts";
import { CONNECTOR_WRITE_ROWS } from "../../../src/connectors/connector-writes/index.ts";
import { MODEL_NEVER_OFFERED_TOOL_IDS } from "../../../src/connectors/connector-writes/model-offerable.ts";
import { serviceOf } from "../../../src/engine/service-of.ts";
import {
  AGENT,
  type Answer,
  code,
  HEAD,
  NOT_PROPOSABLE,
  OWNER,
  type Seen,
  SUSPENDED,
  setupAgentDoorFlowTests,
} from "./agent-door-flow.test-helpers.ts";

const fixture = setupAgentDoorFlowTests();
const { door, rpc, submit, approve, writes, approveForAgents } = fixture;

const MAIL_SEND_TYPES = FORMERLY_PROPOSABLE_MAIL_SENDS;

describe("AD3b: the window is over, with an empty door table every type the earlier door accepted is refused", () => {
  test("the snapshot is the 47 types the earlier door accepted, the seven mail sends among them", () => {
    expect(FORMERLY_PROPOSABLE).toHaveLength(47);
    expect(MAIL_SEND_TYPES).toHaveLength(7);
    for (const t of MAIL_SEND_TYPES) expect(FORMERLY_PROPOSABLE).toContain(t);
  });

  test("each of the 47 types is refused at submit with ERR_CAPTURE_ACTION_NOT_PROPOSABLE: nothing queued, no listing", async () => {
    for (const type of FORMERLY_PROPOSABLE) {
      expect(await code(submit(type)), type).toBe(NOT_PROPOSABLE);
    }
    expect(fixture.listCalls).toEqual([]);
    expect(fixture.store.listBySession(AGENT, 10)).toEqual([]);
  });

  test("the seven mail sends stay refused even with their service enabled and every approvable tool approved", async () => {
    const services = new Set(MAIL_SEND_TYPES.map((t) => serviceOf(t)));
    for (const service of services) {
      approveForAgents(
        service,
        3,
        CONNECTOR_WRITE_ROWS.filter((r) => serviceOf(r.actionType) === service).map(
          (r) => r.toolId,
        ),
      );
    }
    for (const type of MAIL_SEND_TYPES) {
      expect(await code(submit(type)), type).toBe(NOT_PROPOSABLE);
    }
  });

  test("the list view carries no deprecation header and no per-proposal flag", async () => {
    approveForAgents("github", 2, ["github_issue_create"]);
    const out = await submit("github.issue.create");
    const list = (await rpc(OWNER, "approvals.list")) as {
      deprecation?: string;
      proposals: Array<{ id: string; legacy?: boolean }>;
    };
    expect(list).not.toHaveProperty("deprecation");
    expect(list.proposals.find((p) => p.id === out.id)).not.toHaveProperty("legacy");
  });

  test("a proposal queued before the upgrade for a type nobody approved is refused at approval, stays proposed and can be declined", async () => {
    // How a V97-era legacy proposal sits in the table: queued, `legacy = 1`.
    approveForAgents("github", 2, ["github_issue_create"]);
    const queued = await submit("github.issue.create", { owner: "o", repo: "r", title: "t" });
    fixture.db.run("UPDATE capture SET legacy = 1 WHERE id = ?", [queued.id]);
    // The owner's approval of that type is withdrawn (the upgrade left it never approved).
    removeDoorApprovals(fixture.db, "github", "agent");
    expect(await code(approve(queued.id))).toBe(NOT_PROPOSABLE);
    expect(fixture.store.get(queued.id)?.state).toBe("proposed");
    expect(fixture.seen).toEqual([]);
    expect(writes()).toEqual([]);
    expect(await rpc(OWNER, "approvals.decline", { id: queued.id })).toMatchObject({
      state: "rejected",
    });
  });

  test("the door's refusals are the model door's: a broadcast mention, a quick action, a scoped label and a ChatOps channel are refused for an approved type", () => {
    const d = door();
    const cases: Array<[string, Record<string, unknown>]> = [
      ["github.issue.comment.create", { body: "cc @org/team" }],
      ["gitlab.issue.note.create", { body: "/close" }],
      ["gitlab.issue.labels.add", { labels: ["a::b"] }],
      ["slack.message.post", { channel: "C1", text: "<!channel> hi" }],
    ];
    for (const [type, input] of cases) {
      expect(d.refusal(type, input, "approved"), type).toBeDefined();
    }
    expect(d.refusal("github.issue.create", { title: "plain" }, "approved")).toBeUndefined();
  });
});

describe("opt-in: approved by name, on the shared wave, with an unchanged definition", () => {
  test("github.pr.merge is refused without the enable, at wave 3, and enabled-but-unapproved; accepted once approved", async () => {
    expect(await code(submit("github.pr.merge"))).toBe(NOT_PROPOSABLE);
    approveForAgents("github", 3, ["github_pr_close"]);
    expect(await code(submit("github.pr.merge"))).toBe(NOT_PROPOSABLE);
    approveForAgents("github", 4, ["github_pr_close"]);
    expect(await code(submit("github.pr.merge"))).toBe(NOT_PROPOSABLE);
    approveForAgents("github", 4, ["github_pr_merge"]);
    const out = await submit("github.pr.merge", {
      owner: "o",
      repo: "r",
      pullNumber: 1,
      sha: HEAD,
    });
    expect(out.state).toBe("proposed");
    expect(out).not.toHaveProperty("legacy");
    expect(out).not.toHaveProperty("deprecation");
    expect(fixture.listCalls).toContain("github");
  });

  test("a type not approved is never accepted: Wave 4 with no approval, a never-offered row, a bound row", async () => {
    expect(FORMERLY_PROPOSABLE).not.toContain("github.pr.merge");
    expect(await code(submit("github.pr.merge"))).toBe(NOT_PROPOSABLE);
    expect(await code(submit("github.file.commit"))).toBe(NOT_PROPOSABLE);
    const neverOffered = CONNECTOR_WRITE_ROWS.find(
      (r) => MODEL_NEVER_OFFERED_TOOL_IDS.has(r.toolId) && !MAIL_SEND_TYPES.includes(r.actionType),
    );
    expect(neverOffered).toBeDefined();
    expect(await code(submit((neverOffered as { actionType: string }).actionType))).toBe(
      NOT_PROPOSABLE,
    );
  });

  test("a suspended tool is refused as suspended, and its never-approved sibling is refused as not proposable", async () => {
    approveForAgents("github", 2, ["github_issue_create"]);
    fixture.describeTool = (t) => (t === "github_issue_create" ? "changed" : `d ${t}`);
    expect(await code(submit("github.issue.create"))).toBe(SUSPENDED);
    // The sibling that was never approved is refused too (AD3b: there is no legacy case).
    expect(await code(submit("github.issue.comment.create"))).toBe(NOT_PROPOSABLE);
  });

  test("a bound Terraform apply with no approved directory is refused at submit", async () => {
    approveForAgents("iac", 4, ["iac_terraform_apply"]);
    expect(await code(submit("iac.terraform.apply", { workdir: "/x" }))).toBe(NOT_PROPOSABLE);
  });
});

describe("A2 on a real Wave 4 type: github.pr.merge asks for the typed text", () => {
  const INPUT = { owner: "o", repo: "r", pullNumber: 1, sha: HEAD };
  beforeEach(() => approveForAgents("github", 4, ["github_pr_merge"]));

  async function approveWith(a: (r: Seen) => Answer) {
    fixture.answer = a;
    const { id } = await submit("github.pr.merge", INPUT);
    return { id, out: await approve(id) };
  }

  test("only the exact text approves; the prompt carries the before-state and the proposer block", async () => {
    const { out } = await approveWith((r) => ({
      approved: true,
      typed: r.confirmText as string,
      answerSource: "human",
    }));
    expect(out.state).toBe("executed");
    expect(fixture.seen).toHaveLength(1);
    expect(fixture.seen[0]?.confirmText).toBe("github/merge o/r#1");
    expect(fixture.seen[0]?.prompt).toContain("Add the thing");
    expect(fixture.seen[0]?.prompt).toContain("Proposed by an outside agent (UNVERIFIED");
    expect(fixture.seen[0]?.prompt).not.toContain("Deprecated:");
    expect(fixture.seen[0]?.clientId).toBe(OWNER);
    expect(writes()).toHaveLength(1);
  });

  test.each([
    ["an empty answer", () => ""],
    ["a wrong-case answer", () => "GITHUB/MERGE O/R#1"],
    ["a trimmed-away answer (spaces around the text)", () => " github/merge o/r#1 "],
    ["an echo of the prompt", (r: Seen) => r.prompt.slice(0, 400)],
    ["another pull request", () => "github/merge o/r#2"],
  ])("%s is denied and nothing is dispatched", async (_n, typed) => {
    const { out } = await approveWith((r) => ({
      approved: true,
      typed: typed(r),
      answerSource: "human",
    }));
    expect(out.state).toBe("rejected");
    expect(writes()).toEqual([]);
  });

  test.each(["auto", "script"] as const)(
    "the exact text from a %s answer is still denied",
    async (source) => {
      const { out } = await approveWith((r) => ({
        approved: true,
        typed: r.confirmText as string,
        answerSource: source,
      }));
      expect(out.state).toBe("rejected");
      expect(out.reason).toContain("did not come from a person");
      expect(writes()).toEqual([]);
    },
  );

  test("an unreadable before-state is refused before any prompt", async () => {
    fixture.beforeFails = true;
    const { out } = await approveWith(() => ({ approved: true, answerSource: "human" }));
    expect(out.state).toBe("rejected");
    expect(fixture.seen).toEqual([]);
    expect(writes()).toEqual([]);
  });

  test("a head that is not the one the agent named is refused by the row's guard before any prompt", async () => {
    fixture.answer = () => ({ approved: true, answerSource: "human" });
    const { id } = await submit("github.pr.merge", { ...INPUT, sha: "f".repeat(40) });
    const out = await approve(id);
    expect(out.state).toBe("rejected");
    expect(fixture.seen).toEqual([]);
    expect(writes()).toEqual([]);
  });
});
