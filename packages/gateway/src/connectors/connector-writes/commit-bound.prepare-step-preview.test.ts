import { describe, expect, test } from "bun:test";
import { boundInputRefusal, PREPARE_REFUSALS, runPrepareStep } from "../../engine/prepare-step.ts";
import { serviceOf } from "../../engine/service-of.ts";
import type { PlannedAction } from "../../engine/types.ts";
import { mcpClientToolKey } from "../lazy-mesh/tool-map.ts";
import { COMMIT_INPUT_REFUSALS } from "./commit-limits.ts";
import { CONNECTOR_WRITE_ROWS } from "./index.ts";
import { PREPARE_TOOL_IDS } from "./prepare-tools.ts";
import { buildConnectorWritePreviewFrom, renderConnectorWritePreviewLines } from "./preview.ts";
import {
  GH_INPUT,
  GH_REPLY,
  GH_ROW,
  GL_INPUT,
  GL_REPLY,
  GL_ROW,
  HEAD,
  mcp,
  row,
} from "./testing/commit-bound.test-helpers.ts";

describe("the preview, end to end through the prepare step", () => {
  const actionOf = (id: string, input: Record<string, unknown>): PlannedAction => {
    const r = row(id);
    return {
      type: r.actionType,
      origin: "model",
      payload: { mcpToolId: mcpClientToolKey(serviceOf(r.actionType), id), input },
    };
  };

  async function prepared(id: string, input: Record<string, unknown>, reply: unknown) {
    const r = row(id);
    const bound = r.bound;
    if (bound === undefined) throw new Error("not bound");
    return runPrepareStep(
      { gate: async () => "proceed", dispatch: async () => mcp(reply) },
      r,
      bound,
      actionOf(id, input),
      { prepareToolIds: PREPARE_TOOL_IDS },
    );
  }

  test("GitHub: the owner's prompt, golden", async () => {
    const p = await prepared("github_file_commit", GH_INPUT, GH_REPLY);
    const base = buildConnectorWritePreviewFrom(
      actionOf("github_file_commit", GH_INPUT),
      CONNECTOR_WRITE_ROWS,
      () => "personal",
    );
    if (base === undefined || p.diff === undefined) throw new Error("no preview");
    const lines = renderConnectorWritePreviewLines({
      ...base,
      prepared: { status: "ok", fields: p.fields },
      diff: p.diff,
    });
    expect(lines).toEqual([
      "Service: github",
      "Credential: personal",
      "Target:  acme/api@feat/x",
      "Commit to branch feat/x of acme/api as ONE commit (full diff below)",
      "",
      '  Owner: "acme"',
      '  Repository: "api"',
      '  Branch: "feat/x"',
      '  Commit message: "Fix the thing"',
      "  Files: 2 files: src/a.ts, docs/new.md",
      "",
      "Prepared:",
      `  Branch head: ${HEAD} (the commit this change was prepared against; the commit is refused if the branch has moved)`,
      "  Files: 1 new, 1 already in the branch (each is rewritten whole; the diff below shows what changes)",
      "",
      "=== src/a.ts (modified, mode 100644)",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,1 +1,1 @@",
      "-export const a = 1;",
      "+export const a = 2;",
      "=== docs/new.md (new file, mode 100644)",
      "--- /dev/null",
      "+++ b/docs/new.md",
      "@@ -0,0 +1,1 @@",
      "+# New",
      "End of diff: 2 files, +2 -1",
    ]);
    // The head is never owner-visible input: it is not in the preview, only in "Prepared".
    expect(base.otherFields).toEqual([]);
  });

  test("the rendered plus lines are the caller's text, whatever the reply claims", async () => {
    const forged = { ...GH_REPLY, diff: "+++ FORGED", patch: "FORGED", hunks: ["FORGED"] };
    const p = await prepared("github_file_commit", GH_INPUT, forged);
    expect(JSON.stringify(p.diff)).not.toContain("FORGED");
    const plus = p.diff?.files.flatMap((f) =>
      f.hunks.flatMap((h) => h.lines.filter((l) => l.op === "+").map((l) => l.text)),
    );
    expect(plus).toEqual(["export const a = 2;", "# New"]);
  });

  test("GitLab: prepares and shows both files", async () => {
    const p = await prepared("gitlab_commit_create", GL_INPUT, GL_REPLY);
    expect(p.values).toEqual({ expectedHeadSha: HEAD });
    expect(p.diff?.files.map((f) => [f.path, f.state, f.mode])).toEqual([
      ["src/a.ts", "modified", "regular"],
      ["docs/new.md", "new", "regular"],
    ]);
  });

  test("a head that is not 40 hex is the fixed 'unbound' refusal, not a dispatch", async () => {
    await expect(
      prepared("github_file_commit", GH_INPUT, { ...GH_REPLY, headSha: "abc" }),
    ).rejects.toMatchObject({ reason: PREPARE_REFUSALS.unbound });
  });

  test("a commit whose every file is unchanged is refused as nothing to commit", async () => {
    const same = {
      ...GH_INPUT,
      files: [{ path: "src/a.ts", content: "export const a = 1;\n" }],
    };
    const reply = { headSha: HEAD, files: [GH_REPLY.files[0]] };
    await expect(prepared("github_file_commit", same, reply)).rejects.toMatchObject({
      reason: PREPARE_REFUSALS.nothingToCommit,
    });
  });

  test("a rendered diff over 64 KiB is the fixed 'too large' refusal, though input and old text are within their caps", async () => {
    // A full rewrite of a 32 KiB file: 16,384 lines out and 16,384 lines in, three bytes each.
    const input = {
      ...GH_INPUT,
      files: [{ path: "big.txt", content: "y\n".repeat(16_384) }],
    };
    const reply = {
      headSha: HEAD,
      files: [{ path: "big.txt", exists: true, mode: "100644", oldContent: "x\n".repeat(16_384) }],
    };
    expect(
      boundInputRefusal(
        row("github_file_commit").bound as never,
        actionOf("github_file_commit", input),
      ),
    ).toBeUndefined();
    await expect(prepared("github_file_commit", input, reply)).rejects.toMatchObject({
      reason: PREPARE_REFUSALS.diffTooLarge,
    });
  });
});

describe("boundInputRefusal on the real rows", () => {
  const act = (id: string, input: Record<string, unknown>): PlannedAction => ({
    type: row(id).actionType,
    payload: { mcpToolId: id, input },
  });

  test("the row's input hook is the commit input check", () => {
    const tooMany = {
      ...GH_INPUT,
      files: Array.from({ length: 21 }, (_, i) => ({ path: `f${String(i)}`, content: "x" })),
    };
    expect(boundInputRefusal(GH_ROW.bound as never, act("github_file_commit", tooMany))).toBe(
      COMMIT_INPUT_REFUSALS.filesInvalid,
    );
    expect(
      boundInputRefusal(
        GL_ROW.bound as never,
        act("gitlab_commit_create", {
          ...GL_INPUT,
          files: [{ path: "../etc/passwd", content: "x" }],
        }),
      ),
    ).toBe(COMMIT_INPUT_REFUSALS.pathUnsafe);
    expect(
      boundInputRefusal(GH_ROW.bound as never, act("github_file_commit", GH_INPUT)),
    ).toBeUndefined();
  });

  test("a caller-supplied expectedHeadSha is refused first, at the root and in input", () => {
    for (const a of [
      { type: "github.file.commit", payload: { expectedHeadSha: HEAD, input: GH_INPUT } },
      act("github_file_commit", { ...GH_INPUT, expectedHeadSha: HEAD }),
    ] as PlannedAction[]) {
      expect(boundInputRefusal(GH_ROW.bound as never, a)).toBe(PREPARE_REFUSALS.callerBound);
    }
  });
});
