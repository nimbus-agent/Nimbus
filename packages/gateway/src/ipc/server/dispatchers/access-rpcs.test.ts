/** `access.draft` through the real router: params, config and the connection it asks on. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  allow,
  arn,
  type Harness,
  harness,
} from "../../../access/testing/access-sync.test-helpers.ts";
import type { AccessDraftHandle } from "../../../engine/access-draft-executor.ts";
import { LocalIndex } from "../../../index/local-index.ts";
import { createAccessDraftSlot } from "../../../platform/access-draft-slot.ts";
import type { ClientKind } from "../client-kind.ts";
import { phase4RpcSkipped, type ServerCtx } from "../context.ts";
import { tryDispatchPhase4Rpc } from "../dispatchers.ts";
import { RpcMethodError } from "../rpc-error.ts";
import { tryDispatchAccessRpc } from "./access-rpcs.ts";

const ON = "[access_review]\naws = true\n";
let dir: string;
let h: Harness;
let slot: ReturnType<typeof createAccessDraftSlot>;
const handle: AccessDraftHandle = {
  reader: { execute: async () => ({ status: "ok", result: {} }) },
  makeWriter: () => {
    throw new Error("nothing is written here");
  },
  githubIsDotcom: async () => false,
};

beforeEach(async () => {
  slot = createAccessDraftSlot();
  slot.bind(handle);
  dir = mkdtempSync(join(tmpdir(), "nimbus-access-draft-"));
  h = harness(
    {
      roles: [{ name: "app", attached: ["p"] }],
      policies: [{ name: "p", document: allow("s3:*") }],
    },
    { [arn("policy/p")]: { s3: null } },
  );
  await h.sync();
});
afterEach(() => {
  h.db.close();
  rmSync(dir, { recursive: true, force: true });
});

function call(params: unknown, toml = ON, kind: ClientKind = "cli", method = "access.draft") {
  writeFileSync(join(dir, "nimbus.toml"), toml, "utf8");
  const ctx = {
    options: { localIndex: new LocalIndex(h.db), configDir: dir, accessDraft: slot },
    getClientKind: () => kind,
  } as unknown as ServerCtx;
  return tryDispatchPhase4Rpc(ctx, method, params, "conn-7");
}

describe("access.draft routing", () => {
  test("refuses until the executors are bound", async () => {
    slot = createAccessDraftSlot();
    await expect(call({ policy: "p" })).rejects.toThrow("ERR_ACCESS_DRAFT_UNAVAILABLE");
    slot.bind(handle);
    expect(slot.current()).toBe(handle);
  });

  test("a run that stops is an answer", async () => {
    expect(await call({ policy: "p", only: ["s3:*"] })).toMatchObject({
      outcome: "stopped",
      reason: expect.stringContaining("not read whole in the last two days"),
      repo: null,
      branch: null,
    });
  });

  test.each([
    [null, "params must be an object"],
    [{}, "policy must be the name"],
    [{ policy: " " }, "policy must be the name"],
    [{ policy: "p", only: "s3:*" }, "only must be a list"],
    [{ policy: "p", only: [1] }, "only must be a list"],
    [{ policy: "p", yes: true }, "only policy and only are known"],
  ])("%j is refused", async (params, says) => {
    await expect(call(params)).rejects.toThrow(says);
  });

  test("needs the review turned on, and a section that reads", async () => {
    await expect(call({ policy: "p" }, "")).rejects.toThrow("set `aws = true`");
    await expect(call({ policy: "p" }, "[access_review]\naws = 1\n")).rejects.toBeInstanceOf(
      RpcMethodError,
    );
  });

  test("another kind of connection is refused, and other methods are left alone", async () => {
    await expect(call({ policy: "p" }, ON, "editor")).rejects.toThrow("FORBIDDEN_CLIENT");
    const ctx = { options: {} } as unknown as ServerCtx;
    expect(await tryDispatchAccessRpc(ctx, "access.draft", {}, "c")).toBe(phase4RpcSkipped);
  });

  test("a fault of the gateway itself is not dressed as an answer", async () => {
    h.db.close();
    const failed = await call({ policy: "p" }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(failed).toBeInstanceOf(Error);
    expect(failed).not.toBeInstanceOf(RpcMethodError);
  });
});
