import { interactiveCommandDeps } from "../lib/approval-broadcast.ts";
import { hasOwnerTerminal, requireOwnerTerminal } from "../lib/owner-terminal.ts";
import { handleToolApprovalBroadcast, handleToolSaveApprovalBroadcast } from "./tool/approval.ts";
import { type ParsedToolArgs, parseToolArgs } from "./tool/args.ts";
import {
  exitCodeForInvoke,
  exitCodeForSave,
  exitCodeForTool,
  type OutcomeSink,
  renderToolInvokeOutcome,
  renderToolOutcome,
  renderToolSaveOutcome,
  TOOL_EXIT_CODES,
  type ToolInvokeOutcomeShape,
  type ToolOutcomeShape,
  type ToolSaveOutcomeShape,
} from "./tool/outcomes.ts";
import { asRecord } from "./tool/record.ts";
import { renderToolList, type ToolListEntry, toToolListEntry } from "./tool-list.ts";

export {
  formatToolApprovalPrompt,
  formatToolSaveApprovalPrompt,
  handleToolApprovalBroadcast,
  handleToolSaveApprovalBroadcast,
  type ToolApprovalPrompt,
} from "./tool/approval.ts";
export {
  type CredentialBindingArg,
  type CredentialSchemeArg,
  type ParsedToolArgs,
  parseToolArgs,
} from "./tool/args.ts";
export {
  exitCodeForInvoke,
  exitCodeForSave,
  exitCodeForTool,
  type OutcomeSink,
  renderToolInvokeOutcome,
  renderToolOutcome,
  renderToolSaveOutcome,
  TOOL_EXIT_CODES,
  type ToolInvokeOutcomeShape,
  type ToolOutcomeShape,
  type ToolSaveOutcomeShape,
} from "./tool/outcomes.ts";

// -------------------------------------------------------------------------------------------
// Orchestration below. Only the parser above and the pure render/format helpers are unit-tested
// directly with real assertions on message content; the gateway round-trip is exercised through
// injected fakes, matching `exec.ts`'s split.
// -------------------------------------------------------------------------------------------

/**
 * Every `nimbus tool` invocation from this CLI shares one session id. The gateway's
 * `ToolgenRegistry` is keyed by `sessionId` (it also bounds `max_tools_per_session`), and a real
 * agent conversation mints a fresh one per session via `agentRequestContext`. A CLI-originated tool
 * belongs to no such conversation, so a random id per invocation would make `nimbus tool list`
 * unable to find a tool `nimbus tool create` had just registered in a different process. A single
 * fixed id groups every CLI-originated tool into one stable, listable session for the life of the
 * gateway process (the registry itself is in-memory only and does not survive a restart).
 *
 * **This is a real, stated tradeoff, not a bug:** because every CLI invocation is a SEPARATE
 * process sharing this ONE id, `max_tools_per_session` is NOT a per-command-invocation limit for
 * the CLI the way it is for a real agent conversation. It is a single budget of
 * `max_tools_per_session` live generated tools shared by every `nimbus tool create` this gateway
 * process ever serves, gateway-process-lifetime rather than per-invocation. See
 * `docs/cli-reference.md`'s "What `max_tools_per_session` actually bounds from the CLI" note.
 */
export const CLI_TOOLGEN_SESSION_ID = "cli";

/** The slice of the IPC client `nimbus tool` uses. Narrow so a test can supply one. */
export interface ToolClient {
  onNotification(method: string, handler: (params: unknown) => unknown): void;
  call(method: string, params: unknown): Promise<unknown>;
}

/** Seams `runTool` needs from the outside world, matching `exec.ts`'s `RunExecDeps` split. */
export interface RunToolDeps {
  readonly runWithClient: <T>(fn: (c: ToolClient) => Promise<T>) => Promise<T>;
  readonly ask: (message: string) => Promise<unknown>;
  readonly sink: OutcomeSink;
  readonly setExitCode: (code: number) => void;
  /**
   * Whether stdin is an interactive TTY right now. Injected (rather than read from
   * `process.stdin.isTTY` inline) so the non-TTY refusal path is testable without spawning a real
   * detached process — `runTool` never calls `process.exit` itself, only `setExitCode`, so a test
   * can assert the refusal without killing the test runner.
   */
  readonly isInteractiveTty: () => boolean;
}

const defaultDeps: RunToolDeps = {
  // `toolgen.create` / `toolgen.save` can block on the owner answering the approval prompt -- the
  // reason this command needs the shared base's interactive budget rather than the 30s default.
  ...interactiveCommandDeps(),
  isInteractiveTty: () => hasOwnerTerminal(),
};

/** The shared no-terminal refusal (OR-P2-NOTTY): nothing is sent, exit 2. */
function requireTerminal(command: string, method: string, deps: RunToolDeps): boolean {
  const interactive = deps.isInteractiveTty();
  return requireOwnerTerminal(
    command,
    { err: deps.sink.err, setExitCode: deps.setExitCode },
    {
      tty: { stdin: interactive, stdout: interactive },
      hint: `There is no headless path: ${method} is LAN-forbidden and local-only.`,
    },
  );
}

async function runCreateCmd(
  parsed: Extract<ParsedToolArgs, { sub: "create" }>,
  deps: RunToolDeps,
): Promise<void> {
  // Refuse OUTRIGHT in a non-TTY, before any gateway connection is opened. `toolgen.create` is
  // LAN-forbidden and local-only (§ 9.2 of the design spec) -- there is no headless path, by
  // design, because a piped "y" must never be able to approve model-authored code that then runs
  // with the owner's credentials.
  if (!requireTerminal("nimbus tool create", "toolgen.create", deps)) return;

  try {
    const outcome = await deps.runWithClient(async (c) => {
      // Registered before the call: the approval broadcast can share a socket chunk with the
      // response, matching `exec.ts`'s ordering.
      c.onNotification("toolgen.approvalRequest", (params: unknown) =>
        handleToolApprovalBroadcast(params, deps.ask, (requestId, approved) =>
          c.call("toolgen.approvalRespond", { requestId, approved }),
        ),
      );
      return (await c.call("toolgen.create", {
        sessionId: CLI_TOOLGEN_SESSION_ID,
        description: parsed.description,
        hosts: parsed.hosts,
        // Sent now that the gateway consumes them: `toolgen.create` binds per-host at create time,
        // because the toolId does not exist until create runs and adding one to a LIVE tool would
        // change the artifact the owner approved.
        credentials: parsed.credentials.map((cred) => ({ host: cred.host, token: cred.token })),
      })) as ToolOutcomeShape;
    });

    renderToolOutcome(outcome, deps.sink);
    deps.setExitCode(exitCodeForTool(outcome));
  } catch (e) {
    deps.sink.err(`${e instanceof Error ? e.message : String(e)}\n`);
    deps.setExitCode(TOOL_EXIT_CODES.refused);
  }
}

export { renderToolList, type ToolListEntry };

async function runListCmd(
  parsed: Extract<ParsedToolArgs, { sub: "list" }>,
  deps: RunToolDeps,
): Promise<void> {
  try {
    const entries = await deps.runWithClient(async (c) => {
      const res = await c.call("toolgen.list", { sessionId: CLI_TOOLGEN_SESSION_ID });
      const rawTools = asRecord(res)["tools"];
      if (!Array.isArray(rawTools)) return [] as ToolListEntry[];
      const out: ToolListEntry[] = [];
      for (const raw of rawTools) {
        const entry = toToolListEntry(raw);
        if (entry !== undefined) out.push(entry);
      }
      return out;
    });
    if (parsed.json) {
      deps.sink.out(`${JSON.stringify(entries, null, 2)}\n`);
    } else {
      deps.sink.out(renderToolList(entries));
    }
  } catch (e) {
    deps.sink.err(`${e instanceof Error ? e.message : String(e)}\n`);
    deps.setExitCode(TOOL_EXIT_CODES.refused);
  }
}

async function runRevokeCmd(
  parsed: Extract<ParsedToolArgs, { sub: "revoke" }>,
  deps: RunToolDeps,
): Promise<void> {
  try {
    // `toolgen.revoke` drops EVERY half server-side in one call -- the live child
    // (`registry.revoke`), the registry's saved entry, the `generated_tool` row, the
    // `saved/<toolId>` directory, the approved ephemeral script, and every Vault credential bound
    // to the tool -- see `ipc/toolgen-rpc.ts`'s `toolgen.revoke` doc comment. This command's job is
    // only to call that one RPC; there is no separate step for the CLI to forget, because the CLI
    // never touches the gateway's config dir or database directly.
    //
    // `savedRemoved` is surfaced because this command is the WITHDRAWAL PATH the save prompt names
    // ("...until you `nimbus tool revoke` it"). An owner withdrawing a standing approval should be
    // told that a durable one was actually found and dropped, not just that a call succeeded.
    const savedRemoved = await deps.runWithClient(async (c) => {
      const res = await c.call("toolgen.revoke", { toolId: parsed.toolId });
      return (res as { savedRemoved?: unknown } | null)?.savedRemoved === true;
    });
    deps.sink.out(
      savedRemoved === true
        ? `Revoked ${parsed.toolId}. Its saved copy is gone; it will not return after a restart.\n`
        : `Revoked ${parsed.toolId}.\n`,
    );
  } catch (e) {
    deps.sink.err(`${e instanceof Error ? e.message : String(e)}\n`);
    deps.setExitCode(TOOL_EXIT_CODES.refused);
  }
}

async function runSaveCmd(
  parsed: Extract<ParsedToolArgs, { sub: "save" }>,
  deps: RunToolDeps,
): Promise<void> {
  // Same posture as create: `toolgen.save` is LAN-forbidden and local-only, and a STANDING
  // approval is not something a piped "y" may ever grant.
  if (!requireTerminal("nimbus tool save", "toolgen.save", deps)) return;

  try {
    const outcome = await deps.runWithClient(async (c) => {
      c.onNotification("toolgen.saveApprovalRequest", (params: unknown) =>
        handleToolSaveApprovalBroadcast(params, deps.ask, (requestId, approved) =>
          c.call("toolgen.saveApprovalRespond", { requestId, approved }),
        ),
      );
      return (await c.call("toolgen.save", { toolId: parsed.toolId })) as ToolSaveOutcomeShape;
    });

    renderToolSaveOutcome(outcome, deps.sink);
    deps.setExitCode(exitCodeForSave(outcome));
  } catch (e) {
    deps.sink.err(`${e instanceof Error ? e.message : String(e)}\n`);
    deps.setExitCode(TOOL_EXIT_CODES.refused);
  }
}

/**
 * `nimbus tool run <tool-id>` invokes an already-saved, owner-approved tool -- it obtains no
 * consent of its own (there is no `onNotification` registration here, unlike `create`/`save`) and
 * carries no `isInteractiveTty()` guard, DELIBERATELY: the standing approval `nimbus tool save`
 * granted is the operational meaning of "run this in every future session, unattended", and `run`
 * is that promise kept, not a fresh grant. Headless-capable by design.
 *
 * No `sessionId` is sent -- the gateway derives the audit session server-side, and a caller
 * naming its own session would be attributing its own audit row.
 */
async function runRunCmd(
  parsed: Extract<ParsedToolArgs, { sub: "run" }>,
  deps: RunToolDeps,
): Promise<void> {
  try {
    const outcome = await deps.runWithClient(async (c) => {
      return (await c.call("toolgen.invoke", {
        toolId: parsed.toolId,
        input: parsed.input,
      })) as ToolInvokeOutcomeShape;
    });

    renderToolInvokeOutcome(outcome, deps.sink, parsed.json);
    deps.setExitCode(exitCodeForInvoke(outcome));
  } catch (e) {
    deps.sink.err(`${e instanceof Error ? e.message : String(e)}\n`);
    deps.setExitCode(TOOL_EXIT_CODES.refused);
  }
}

/**
 * Binds a credential to a host the named tool was ALREADY approved to reach (spec § 8.3) -- the
 * fix for a saved tool that lost its Vault binding across a restart, and the first user-facing
 * path for `header`/`basic` bindings (their parser has existed since PR 1; only `bearer` had
 * anywhere to go). Never widens the tool's approved scope from here: `credentialHosts` lives
 * inside the signed artifact, so a host outside it is refused server-side
 * (`ERR_TOOLGEN_CREDENTIAL_HOST_UNKNOWN`) rather than silently accepted.
 *
 * This REPLACES the permanent refusal stub that shipped in PR 1/2 -- there is no live tool this
 * command cannot reach anymore; "revoke and recreate" is no longer the only path.
 */
async function runCredentialSetCmd(
  parsed: Extract<ParsedToolArgs, { sub: "credential-set" }>,
  deps: RunToolDeps,
): Promise<void> {
  try {
    await deps.runWithClient(async (c) => {
      await c.call("toolgen.credentialSet", {
        toolId: parsed.toolId,
        host: parsed.host,
        binding: parsed.scheme,
      });
    });
    deps.sink.out(`Credential bound for ${parsed.toolId} @ ${parsed.host}.\n`);
  } catch (e) {
    deps.sink.err(`${e instanceof Error ? e.message : String(e)}\n`);
    deps.setExitCode(TOOL_EXIT_CODES.refused);
  }
}

export async function runTool(args: string[], deps: RunToolDeps = defaultDeps): Promise<void> {
  let parsed: ParsedToolArgs;
  try {
    parsed = parseToolArgs(args);
  } catch (e) {
    deps.sink.err(`${e instanceof Error ? e.message : String(e)}\n`);
    deps.setExitCode(TOOL_EXIT_CODES.refused);
    return;
  }

  switch (parsed.sub) {
    case "create":
      await runCreateCmd(parsed, deps);
      return;
    case "list":
      await runListCmd(parsed, deps);
      return;
    case "revoke":
      await runRevokeCmd(parsed, deps);
      return;
    case "save":
      await runSaveCmd(parsed, deps);
      return;
    case "run":
      await runRunCmd(parsed, deps);
      return;
    case "credential-set":
      await runCredentialSetCmd(parsed, deps);
      return;
  }
}
