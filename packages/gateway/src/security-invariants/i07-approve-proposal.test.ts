import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read } from "../../test/helpers/security-invariants.ts";

const ROOT = join(import.meta.dir, "..", "..", "..", "..");

describe("I7 — approving an agent's proposal starts in the shell, never in the renderer", () => {
  test("the desktop shell sends approvals.approve from one place, after a native dialog", async () => {
    const dir = "packages/ui/src-tauri/src";
    const senders: string[] = [];
    for (const f of new Bun.Glob("**/*.rs").scanSync(join(ROOT, dir))) {
      if (
        !f.endsWith("_tests.rs") &&
        stripComments(await read(`${dir}/${f}`)).includes('"approvals.approve"')
      ) {
        senders.push(f);
      }
    }
    expect(senders).toEqual(["approve_proposal.rs"]);
    const src = stripComments(await read(`${dir}/approve_proposal.rs`));
    // The read, the dialogs and the send, in that order; and only the main window may start it.
    const at = ['"approvals.get"', "ask(page", '"approvals.approve"'].map((s) => src.indexOf(s));
    expect(at.every((i) => i > 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(src).toContain('window.label() != "main"');
    expect(src).toContain(".show_with_result(");
  });
});
