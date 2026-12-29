import { describe, expect, test } from "bun:test";

describe("I27 — outbound share gated by share.publish HITL action", () => {
  test("HITL_REQUIRED includes share.publish", async () => {
    const { HITL_REQUIRED } = await import("../engine/executor.ts");
    expect(HITL_REQUIRED.has("share.publish")).toBe(true);
  });

  // Replay executes tool calls named by an untrusted share file against the owner's live
  // credentialed mesh, so the read-only classifier is a security boundary and not a convenience.
  // It classifies by NAME: `iac_pulumi_preview` (a tool until connectors 0.40.0) once matched the
  // `preview` verb, and it ran `pulumi preview --cwd <caller-supplied directory>`, which EVALUATES
  // the stack program there. Re-adding any verb that a process-spawning tool can carry reopens that
  // path, so the name stays in this list.
  test("the replay read-only classifier admits no process-spawning tool", async () => {
    const { isReadOnlyToolId } = await import("../share/read-tool-registry.ts");
    for (const id of [
      "iac_terraform_plan",
      "iac_terraform_destroy_plan",
      "iac_terraform_show_json",
      "iac_terraform_apply",
      "iac_terraform_destroy",
      "iac_cloudformation_changeset_create",
      "iac_cloudformation_changeset_discard",
      "iac_cloudformation_deploy",
      "iac_pulumi_preview",
      "iac_pulumi_up",
      "k8s_manifest_plan",
      "k8s_manifest_apply",
    ]) {
      expect(isReadOnlyToolId(id)).toBe(false);
    }
  });

  // 2026-12-22 (owner ruling 2026-12-21): only the owner's surfaces start and answer a share, and the
  // editor answers only its own connection's request; the request reaches the connection that raised it.
  test("share kinds: cli, ui and editor start a share; cli and ui answer any, editor its own", async () => {
    const { SHARE_CREATE_BY_KIND, SHARE_ANSWER_BY_KIND } = await import(
      "../ipc/_lib/owner-kinds.ts"
    );
    const starters = Object.entries(SHARE_CREATE_BY_KIND).filter(([, ok]) => ok);
    expect(starters.map(([k]) => k).sort()).toEqual(["cli", "editor", "ui"]);
    expect(SHARE_ANSWER_BY_KIND).toMatchObject({
      cli: "any",
      ui: "any",
      editor: "own",
      mcp: "none",
    });
  });

  test("the wiring answers only what the answering connection may answer, and denies on disconnect", async () => {
    const { ShareConsentBroker } = await import("../share/share-consent-broker.ts");
    const { bindShareConsentSend, shareApprovalDeps } = await import(
      "../platform/assemble/share-consent-wiring.ts"
    );
    const broker = new ShareConsentBroker();
    const sent: string[] = [];
    bindShareConsentSend(broker, {
      notify: (id) => sent.push(`client:${id}`) > 0,
      notifyKind: (kind) => sent.push(`kind:${kind}`),
    });
    const deps = shareApprovalDeps(broker, 60_000);
    const extra = { destination: null, origin: { clientId: "A", kind: "cli" } };
    const answer = deps.requestApproval("s", "transcript", "file", {}, [], extra);
    expect(sent).toEqual(["client:A"]);
    const id = broker.pendingIds()[0] ?? "";
    expect(deps.respondApproval(id, true, (o) => o?.clientId === "B")).toBe(false);
    deps.onClientDisconnected("A");
    expect(await answer).toBe(false);
  });
});
