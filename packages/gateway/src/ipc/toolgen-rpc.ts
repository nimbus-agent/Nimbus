import { asRecord } from "../connectors/unknown-record.ts";
import { writeToolCredential } from "../toolgen/toolgen-credentials.ts";
import { createGeneratedTool, normalizeHost } from "../toolgen/toolgen-gate.ts";
import { invokeSavedTool } from "../toolgen/toolgen-invoke-gate.ts";
import { saveGeneratedTool } from "../toolgen/toolgen-save-gate.ts";
import { listSavedTools } from "../toolgen/toolgen-saved-repo.ts";
import {
  CLI_TOOLGEN_SESSION_ID,
  ERR_TOOLGEN_CREDENTIAL_HOST_UNKNOWN,
  ToolgenError,
} from "../toolgen/toolgen-types.ts";
import {
  dispatchByMethod,
  type RpcMethodHandlerMap,
  type RpcMissOrHit,
} from "./_lib/dispatch-by-method.ts";
import { requireOwnerAnswer } from "./_lib/owner-answer.ts";
import { stringArrayAllOrNothing } from "./rpc-params.ts";
import {
  requireString,
  type ToolgenCallCtx,
  type ToolgenRpcCtx,
  ToolgenRpcError,
} from "./toolgen-rpc/context.ts";
import { isEphemeralEnvelope, toListEntry, toSavedListEntry } from "./toolgen-rpc/listing.ts";
import {
  assertCallerToolId,
  parseCredentialBinding,
  parseCredentials,
} from "./toolgen-rpc/params.ts";
import { withdrawTool } from "./toolgen-rpc/withdraw.ts";

export {
  type ToolgenCallCtx,
  type ToolgenRpcCtx,
  ToolgenRpcError,
} from "./toolgen-rpc/context.ts";

/**
 * Every host `toolgen.credentialSet` may bind a credential for: the LIVE ephemeral envelope's
 * signed `credentialHosts` if the tool is still running this session, else the HEALTHY saved
 * envelope's -- the exact same signed list the create/save gate already put in front of the owner.
 * An unknown or unhealthy-saved toolId resolves to an EMPTY list, so binding a credential for it
 * refuses the same way a genuinely-out-of-scope host would (`credentialHostsFor`'s `?? []` in
 * `platform/assemble/toolgen-boot.ts` is the identical fail-closed shape at the broker).
 */
function credentialHostsForTool(ctx: ToolgenRpcCtx, toolId: string): readonly string[] {
  const live = ctx.gateDeps.registry.get(toolId);
  if (live !== undefined) return live.artifact.credentialHosts;
  const saved = ctx.gateDeps.registry.savedTools().find((s) => s.toolId === toolId);
  return saved?.artifact.credentialHosts ?? [];
}

/** Only the owner's CLI and desktop answer the create and the save prompt (I63). */
function requireToolAnswer(ctx: ToolgenCallCtx, method: string): void {
  requireOwnerAnswer(ctx.callerKind, method, "ERR_TOOLGEN_FORBIDDEN_CLIENT", ToolgenRpcError);
}

const HANDLERS: RpcMethodHandlerMap<ToolgenCallCtx> = {
  // The I39 chokepoint's only transport. Everything crossing this boundary is `unknown` until
  // validated -- no casts on `params`.
  "toolgen.create": async (params, ctx) => {
    const rec = asRecord(params) ?? {};
    const sessionId = requireString(params, "sessionId");
    const description = requireString(params, "description");
    // All or nothing: a mixed array is an EMPTY host list, never the partial one its string
    // elements would make — a host list nobody typed. `createGeneratedTool` refuses an empty list
    // outright (`ERR_TOOLGEN_HOST_NOT_ALLOWED`), so a malformed `hosts` array becomes a clean
    // refusal rather than a partially-granted tool.
    const hosts = stringArrayAllOrNothing(rec["hosts"]);
    return createGeneratedTool(
      { sessionId, description, hosts },
      ctx.gateDeps,
      parseCredentials(rec["credentials"]),
    );
  },

  "toolgen.approvalRespond": (params, ctx) => {
    requireToolAnswer(ctx, "toolgen.approvalRespond");
    const requestId = requireString(params, "requestId");
    // Strict `=== true`: a missing or malformed field must read as denial, never approval.
    const approved = asRecord(params)?.["approved"] === true;
    return { matched: ctx.consent.respond(requestId, approved) };
  },

  // Live ephemeral tools for THIS session (a terminated one is not offered back to a caller as
  // though it still worked -- `ToolgenRegistry.forSession` already applies that filter), UNION
  // every SAVED tool regardless of session or health -- see `toSavedListEntry`'s docstring for why
  // that second half is read from the DB rather than `registry.savedTools()` alone.
  "toolgen.list": (params, ctx) => {
    const sessionId = requireString(params, "sessionId");
    const ephemeral = ctx.gateDeps.registry
      .forSession(sessionId)
      .filter(isEphemeralEnvelope)
      .map(toListEntry);
    const healthyById = new Map(
      ctx.gateDeps.registry.savedTools().map((e) => [e.toolId, e] as const),
    );
    const saved = listSavedTools(ctx.gateDeps.db).map((row) => toSavedListEntry(row, healthyById));
    return { tools: [...ephemeral, ...saved] };
  },

  // The SECOND standing-approval prompt in this codebase (I40 / spec § 6.1) -- see `saveGeneratedTool`'s
  // own docstring for why persisting a tool is a fact create-time consent never covered. Routed
  // through `ctx.saveDeps`, never `ctx.gateDeps`: they share ONE registry and db instance, but the
  // save gate's approval broker, org-policy read and Vault access are its own dependency set.
  "toolgen.save": async (params, ctx) => {
    const toolId = requireString(params, "toolId");
    return saveGeneratedTool({ toolId }, ctx.saveDeps);
  },

  // Answers a `toolgen.saveApprovalRequest` -- the SAVE broker's own respond channel,
  // deliberately never `ctx.consent` (the create broker). Mirrors `toolgen.approvalRespond` above
  // field-for-field; the only difference is which `ConsentBroker` instance owns the pending
  // request, and getting that wrong would make a save prompt silently unanswerable (it would time
  // out, fail-closed, rather than throwing -- see `saveConsent`'s docstring on `ToolgenRpcCtx`).
  "toolgen.saveApprovalRespond": (params, ctx) => {
    requireToolAnswer(ctx, "toolgen.saveApprovalRespond");
    const requestId = requireString(params, "requestId");
    const approved = asRecord(params)?.["approved"] === true;
    return { matched: ctx.saveConsent.respond(requestId, approved) };
  },

  // Binds a credential to a host the tool was ALREADY approved to reach -- the fix for a saved
  // tool that lost its Vault binding across a restart (spec § 8.3/8.4), and the first user-facing
  // path for `header`/`basic` bindings. Never widens `credentialHosts`: that list is part of the
  // signed artifact, so admitting a new host here would let a standing approval quietly cover a
  // host the owner never consented to.
  "toolgen.credentialSet": async (params, ctx) => {
    const toolId = requireString(params, "toolId");
    // The other method whose caller-supplied id becomes part of a Vault key
    // (`toolgen.<toolId>.<hostSlug>`). The `credentialHosts` membership check below already fails
    // closed for an id no tool bears -- an unknown tool resolves to an EMPTY host list -- but that
    // makes the keyspace boundary depend on a lookup two steps away rather than on the id itself,
    // which is the shape that let `toolgen.revoke` reach `toolgen.signing.`.
    assertCallerToolId(toolId);
    const rawHost = requireString(params, "host");
    const binding = parseCredentialBinding(asRecord(params)?.["binding"]);
    // Normalised ONCE, then used for BOTH the membership check and the Vault key -- see
    // `toolgen-gate.ts:293-294`'s postmortem on what happens when those two uses see different
    // spellings of the same host.
    const host = normalizeHost(rawHost);
    const credentialHosts = credentialHostsForTool(ctx, toolId);
    if (!credentialHosts.includes(host)) {
      // Named codes exist so a caller distinguishes refusals via `.code`, never by matching on
      // message text (`ToolgenError`'s own docstring) -- no other `ToolgenError` site in
      // `toolgen/` embeds its code into the message, and Task 1 of this branch reverted the same
      // pattern on `toolgen-portable-manifest.ts` for the identical reason. The message still
      // names BOTH host spellings, which is the part that actually helps a refused owner.
      throw new ToolgenError(
        ERR_TOOLGEN_CREDENTIAL_HOST_UNKNOWN,
        `host "${rawHost}" (normalised: "${host}") is not among tool "${toolId}"'s approved ` +
          `credential hosts: [${credentialHosts.join(", ")}]`,
      );
    }
    // The Vault only -- never a log line, never the response. `ToolgenSaveDeps.vault` is reused
    // rather than adding a second Vault reference to this ctx: `toolgen.save` and
    // `toolgen.credentialSet` are the two write paths this surface adds, and both reach the same
    // Vault instance the gateway constructed once at boot.
    await writeToolCredential(ctx.saveDeps.vault, toolId, host, binding);
    return { bound: true };
  },

  // The withdrawal path, for a STANDING approval above all (I40): see `withdrawTool`.
  "toolgen.revoke": async (params, ctx) => {
    const toolId = requireString(params, "toolId");
    assertCallerToolId(toolId);
    return withdrawTool(ctx, toolId);
  },

  /**
   * Task 4's IPC surface for `invokeSavedTool` (Tasks 1-3). CLI-only (no path to it from
   * `engine/agent.ts` this release — see `NimbusEngineAgentDeps.toolgen`'s docstring) and, like
   * every other `toolgen.*` method, LAN-forbidden via the whole-namespace entry in `lan-rpc.ts`
   * rather than a per-method one.
   */
  "toolgen.invoke": async (params, ctx) => {
    const rec = asRecord(params) ?? {};
    const toolId = requireString(params, "toolId");
    // Same guard `toolgen.revoke` and `toolgen.credentialSet` already apply above: it refuses the
    // reserved id `signing`, whose Vault prefix IS the signing keypair's, and rejects
    // path-traversal shapes. A caller-supplied tool id must never skip it.
    assertCallerToolId(toolId);
    const rawInput = rec["input"];
    const input = rawInput === undefined ? {} : (asRecord(rawInput) ?? undefined);
    if (input === undefined) {
      throw new ToolgenRpcError(-32602, "input must be a JSON object");
    }
    // SERVER-derived, never caller-supplied -- the caller does not get to name the session its
    // own audit row is attributed to. `invokeSavedTool` projects this onto the `tool.invoke`
    // row's `sessionId` (Task 3); omitting it here would leave every production row without the
    // attribution every other audit row carries, while a unit test that passes one explicitly
    // would still go green.
    return invokeSavedTool({ toolId, input, sessionId: CLI_TOOLGEN_SESSION_ID }, ctx.invokeDeps);
  },
};

export function dispatchToolgenRpc(
  method: string,
  params: unknown,
  ctx: ToolgenCallCtx,
): Promise<RpcMissOrHit> {
  return dispatchByMethod(method, params, ctx, HANDLERS);
}
