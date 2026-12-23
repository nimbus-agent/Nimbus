/**
 * I71 (f): `nimbus access draft` reads only the listed files, writes only what a person approved step by
 * step, and serves only the owner's own surfaces. The steps and refusals are in `access/draft.test.ts`; the
 * edit itself in `access/terraform/draft-edit.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { checkAccessReview } from "../../../../scripts/structure-audit/invariants/access-review.ts";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read } from "../../test/helpers/security-invariants.ts";
import {
  type FakeGithub,
  fakeGithub,
  MAPPING,
} from "../access/testing/access-draft.test-helpers.ts";
import { allow, arn, type Harness, harness } from "../access/testing/access-sync.test-helpers.ts";
import { mcpClientToolKey } from "../connectors/lazy-mesh/tool-map.ts";
import { accessReadInput } from "../engine/access-read.ts";
import { AccessRpcError, accessDraft } from "../ipc/access-rpc.ts";
import { checkLanMethodAllowed } from "../ipc/lan-rpc.ts";
import type { ClientKind } from "../ipc/server/client-kind.ts";
import { demoRefusal } from "../ipc/server/demo-gate.ts";

const DOCUMENT = allow(["s3:Get*", "sqs:*"]);
const FILE = `resource "aws_iam_policy" "p" {
  name   = "p"
  policy = jsonencode(${JSON.stringify(DOCUMENT)})
}
`;

let h: Harness;
let g: FakeGithub;
beforeEach(async () => {
  h = harness(
    { roles: [{ name: "app", attached: ["p"] }], policies: [{ name: "p", document: DOCUMENT }] },
    { [arn("policy/p")]: { sqs: null } },
  );
  await h.syncFor(31);
  g = fakeGithub(h, FILE);
});
afterEach(() => h.db.close());

const readAction = (tool: string, input: Record<string, unknown>) => ({
  type: "github.access.read",
  payload: { mcpToolId: mcpClientToolKey("github", tool), input },
});

describe("I71 (f): the read reaches the listed files and nothing else", () => {
  test("the read of a listed entry goes through, with an egress row before it", async () => {
    const answer = await g.handle.reader.execute(
      readAction("github_files_get", accessReadInput(MAPPING)),
    );
    expect(answer.status).toBe("ok");
    const rows = h.db.query("SELECT destination, method FROM egress_ledger").all();
    expect(rows).toEqual([{ destination: "github", method: "github.access.read" }]);
  });

  test.each([
    ["another file", "github_files_get", accessReadInput({ ...MAPPING, files: [".env"] })],
    ["another repository", "github_files_get", accessReadInput({ ...MAPPING, repo: "acme/app" })],
    ["another branch", "github_files_get", accessReadInput({ ...MAPPING, base: "dev" })],
    ["one more field", "github_files_get", { ...accessReadInput(MAPPING), x: 1 }],
    ["a write", "github_branch_create", accessReadInput(MAPPING)],
    ["another read", "github_commit_prepare", accessReadInput(MAPPING)],
  ])("%s is refused before GitHub is called", async (_what, tool, input) => {
    const outcome = await g.handle.reader.execute(readAction(tool, input)).then(
      (r) => r.status,
      (e: unknown) => String(e),
    );
    // A write needs an approval, and this executor asks nobody.
    expect(outcome).toMatch(/^rejected$|ERR_ACCESS_READ_NOT_LISTED|ERR_BEFORE_READ_NOT_A_READ/);
    expect(g.calls).toEqual([]);
  });

  test("an org policy that wants an approval stops it, and nobody is asked", async () => {
    g = fakeGithub(h, FILE, { isHitlRequiredByPolicy: () => true });
    expect(await g.draft()).toMatchObject({
      outcome: "stopped",
      reason: "your org policy wants an approval for this read, so it was not made",
    });
    expect([g.calls, g.prompts]).toEqual([[], []]);
  });
});

describe("I71 (f): only a person approves, at each step", () => {
  test.each(["auto", "script", "unknown", "delegate", "remote"] as const)(
    "a yes from %s is a no",
    async (answerSource) => {
      g.answerSource = answerSource;
      const done = await g.draft();
      expect(done).toMatchObject({ outcome: "stopped", branch: null });
      expect(JSON.stringify(done)).toContain("only a person can approve this");
      expect(g.calls.map((c) => c.tool)).toEqual(["github_files_get"]);
    },
  );

  test("the executors have no delegation and no standing rules, and the gateway binds them off a demo root", async () => {
    const builder = stripComments(
      await read("packages/gateway/src/engine/access-draft-executor.ts"),
    );
    expect(builder).not.toMatch(/standingRules|delegation|unattended/);
    expect(builder.match(/newExecutorOnChannel\(/g)).toHaveLength(2);
    const main = await read("packages/gateway/src/gateway-main.ts");
    const bind = main.indexOf("platform.accessDraft.bind(");
    const guard = main.lastIndexOf("if (", bind);
    expect(main.slice(guard)).toStartWith("if (platform.paths.demo !== true) {");
    expect(main.slice(guard, bind)).not.toContain("\n  }\n");
    expect(demoRefusal("access.draft")?.message).toContain("ERR_DEMO_FORBIDDEN");
  });
});

describe("I71 (f): the owner's own surfaces only", () => {
  const call = (kind: ClientKind, params: unknown = { policy: "p" }) =>
    accessDraft(
      params,
      { db: h.db, configDir: undefined, handle: undefined },
      { kind, clientId: "c" },
    );

  test.each(["editor", "mcp", "http", "chatops", "fleet", "push", "unknown"] as const)(
    "%s is refused before its params are read",
    async (kind) => {
      await expect(call(kind, null)).rejects.toThrow("ERR_ACCESS_FORBIDDEN_CLIENT");
    },
  );

  test("cli and ui get past the check, and an unbound gateway refuses", async () => {
    for (const kind of ["cli", "ui"] as const) {
      await expect(call(kind)).rejects.toThrow("ERR_ACCESS_DRAFT_UNAVAILABLE");
      await expect(call(kind, null)).rejects.toBeInstanceOf(AccessRpcError);
    }
  });

  test("not over LAN, not from the desktop's page, not on MCP", async () => {
    expect(() =>
      checkLanMethodAllowed("access.draft", { peerId: "p", writeAllowed: true }),
    ).toThrow(/not callable over LAN/);
    const bridge = await read("packages/ui/src-tauri/src/gateway_bridge.rs");
    expect(bridge).not.toContain("access.draft");
  });
});

describe("I71 (f): the static half", () => {
  test("a second builder, caller or coordinator is caught, and the real files pass", async () => {
    const paths = [
      "gateway-main.ts",
      "access/draft.ts",
      "access/draft-plan.ts",
      "access/terraform/edit.ts",
      "engine/access-draft-executor.ts",
      "engine/access-read.ts",
      "ipc/access-rpc.ts",
      "commands/data-delete.ts",
      "index/item-store.ts",
    ];
    const files = await Promise.all(
      paths.map(async (p) => {
        const relPath = `packages/gateway/src/${p}`;
        return { relPath, contents: await read(relPath) };
      }),
    );
    expect(checkAccessReview(files)).toEqual([]);
    const other = (contents: string) =>
      checkAccessReview([...files, { relPath: "packages/gateway/src/x.ts", contents }]);
    for (const text of [
      "buildAccessDraftHandle({});",
      'const type = "github.access.read";',
      "await draftAccess(deps, request);",
    ]) {
      expect(other(text).map((v) => v.rule)).toEqual(["access-draft"]);
    }
    const looser = files.map((f) =>
      f.relPath.endsWith("gateway-main.ts")
        ? { ...f, contents: f.contents.replace(/humanConsent: .*/, "humanConsent: () => consent,") }
        : f,
    );
    expect(checkAccessReview(looser).map((v) => v.rule)).toEqual(["access-draft"]);
  });
});
