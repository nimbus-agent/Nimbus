import { afterEach, describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read, readAssembleFamily } from "../../test/helpers/security-invariants.ts";
import { type ExecApprovalInput, ExecConsentBroker } from "../exec/exec-consent-broker.ts";
import { OWNER_WRITE_BY_KIND } from "../ipc/_lib/owner-kinds.ts";
import { dispatchExecRpc, type ExecCallCtx } from "../ipc/exec-rpc.ts";
import type { ClientKind } from "../ipc/server/client-kind.ts";
import { dispatchToolgenRpc, type ToolgenCallCtx } from "../ipc/toolgen-rpc.ts";
import { ownerPromptSend } from "../platform/assemble/owner-prompt-send.ts";
import {
  type ToolgenApprovalInput,
  ToolgenConsentBroker,
  type ToolgenSaveApprovalInput,
  ToolgenSaveConsentBroker,
} from "../toolgen/toolgen-consent-broker.ts";
import type { ConsentBroker } from "../util/consent-broker.ts";
import type { ApprovalVerdict } from "../util/owner-prompt-timeout.ts";

const KINDS = Object.keys(OWNER_WRITE_BY_KIND) as ClientKind[];
const OWNERS = KINDS.filter((k) => OWNER_WRITE_BY_KIND[k]);
const OTHERS = KINDS.filter((k) => !OWNER_WRITE_BY_KIND[k]);

const openBrokers: ConsentBroker<object>[] = [];
afterEach(() => {
  for (const b of openBrokers.splice(0)) b.clear();
});

/** One prompt with its answer method, on brokers of its own. */
interface Door {
  readonly respond: string;
  readonly refusal: string;
  readonly pendingIds: () => string[];
  readonly raise: () => Promise<ApprovalVerdict>;
  readonly answer: (kind: ClientKind, params: unknown) => Promise<unknown>;
}

function execDoor(): Door {
  const consent = new ExecConsentBroker();
  openBrokers.push(consent);
  return {
    respond: "exec.approvalRespond",
    refusal: "ERR_EXEC_FORBIDDEN_CLIENT",
    pendingIds: () => consent.pendingIds(),
    raise: () => consent.requestVerdict({} as ExecApprovalInput, 60_000),
    answer: (callerKind, params) =>
      dispatchExecRpc("exec.approvalRespond", params, {
        consent,
        callerKind,
      } as unknown as ExecCallCtx),
  };
}

function toolgenDoor(which: "create" | "save"): Door {
  const consent = new ToolgenConsentBroker();
  const saveConsent = new ToolgenSaveConsentBroker();
  openBrokers.push(consent, saveConsent);
  const respond = which === "create" ? "toolgen.approvalRespond" : "toolgen.saveApprovalRespond";
  return {
    respond,
    refusal: "ERR_TOOLGEN_FORBIDDEN_CLIENT",
    pendingIds: () => (which === "create" ? consent : saveConsent).pendingIds(),
    raise: () =>
      which === "create"
        ? consent.requestVerdict({} as ToolgenApprovalInput, 60_000)
        : saveConsent.requestVerdict({} as ToolgenSaveApprovalInput, 60_000),
    answer: (callerKind, params) =>
      dispatchToolgenRpc(respond, params, {
        consent,
        saveConsent,
        callerKind,
      } as unknown as ToolgenCallCtx),
  };
}

const DOORS: ReadonlyArray<readonly [string, () => Door]> = [
  ["running code (I33)", execDoor],
  ["creating a tool (I39)", () => toolgenDoor("create")],
  ["saving a tool (I40)", () => toolgenDoor("save")],
];

async function refusalOf(p: Promise<unknown>): Promise<{ code: unknown; message: string }> {
  try {
    await p;
  } catch (e) {
    return { code: (e as { rpcCode?: unknown }).rpcCode, message: (e as Error).message };
  }
  return { code: undefined, message: "answered" };
}

describe("I63 — only the terminal and the desktop app answer the prompts for running code and for generated tools", () => {
  test("the kinds under test are the owner write kinds and all the others", () => {
    expect([...OWNERS].sort()).toEqual(["cli", "ui"]);
    expect(OTHERS).toContain("editor");
    expect(OTHERS).toContain("mcp");
    expect(OTHERS).toContain("unknown");
  });

  test.each(DOORS)(
    "%s: every other kind is refused, and the prompt stays open",
    async (_n, make) => {
      const door = make();
      const verdict = door.raise();
      const [requestId] = door.pendingIds();
      for (const kind of OTHERS) {
        for (const params of [{ requestId, approved: true }, { requestId, approved: false }, {}]) {
          const { code, message } = await refusalOf(door.answer(kind, params));
          expect(code, kind).toBe(-32000);
          expect(message, kind).toStartWith(`${door.refusal}: ${door.respond} `);
        }
      }
      expect(door.pendingIds()).toEqual([requestId ?? "none"]);
      // The prompt was really open: the owner's own answer still settles it.
      expect(await door.answer("cli", { requestId, approved: true })).toEqual({
        kind: "hit",
        value: { matched: true },
      });
      expect(await verdict).toBe("approved");
    },
  );

  test.each(DOORS)("%s: each owner kind may say yes and no", async (_n, make) => {
    for (const kind of OWNERS) {
      for (const approved of [true, false]) {
        const door = make();
        const verdict = door.raise();
        const [requestId] = door.pendingIds();
        expect(await door.answer(kind, { requestId, approved }), kind).toEqual({
          kind: "hit",
          value: { matched: true },
        });
        expect(await verdict, kind).toBe(approved ? "approved" : "denied");
      }
    }
  });

  test("a prompt is sent to the kinds that may answer it, and to no other", () => {
    const sent: Array<{ kind: ClientKind; method: string; params: unknown }> = [];
    ownerPromptSend({
      notifyKind: (kind, method, params) => {
        sent.push({ kind, method, params });
        return 1;
      },
    })("exec.approvalRequest", { requestId: "r1", codeBody: "1" });
    expect(sent.map((s) => s.kind).sort()).toEqual([...OWNERS].sort());
    for (const s of sent) {
      expect(s.method).toBe("exec.approvalRequest");
      expect(s.params).toEqual({ requestId: "r1", codeBody: "1" });
    }
  });

  test("source pins: the three prompts are bound to that send once each, and never to a broadcast", async () => {
    const family = Object.values(await readAssembleFamily())
      .map((text) => stripComments(text))
      .join("\n");
    for (const broker of ["execConsent", "toolgenConsent", "toolgenSaveConsent"]) {
      expect(family.split(`${broker}.setBroadcast(`), broker).toHaveLength(2);
      expect(family.split(`${broker}.setBroadcast(ownerPromptSend(ipc));`), broker).toHaveLength(2);
    }
  });

  test("source pins: the kind is the connection's own, read by the router", async () => {
    const router = stripComments(
      await read("packages/gateway/src/ipc/server/dispatchers/tribal-compute-rpcs.ts"),
    );
    for (const dispatch of ["dispatchExecRpc", "dispatchToolgenRpc"]) {
      expect(router).toMatch(
        new RegExp(
          `await ${dispatch}\\(method, params, \\{\\s*\\.\\.\\.rpc,\\s*callerKind: ctx\\.getClientKind\\(clientId\\),?\\s*\\}\\)`,
        ),
      );
    }
  });
});
