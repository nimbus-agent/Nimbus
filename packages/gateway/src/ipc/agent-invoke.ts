// Type-only module: NO executable runtime logic. It is exact-path-excluded from the coverage floor
// in scripts/coverage-floor/exclusions.ts (a type-only file emits no SF: lcov record). Adding runtime
// logic here would silently bypass the floor — put runtime logic in a separate, covered module.
import type { AgentChoiceReport } from "../engine/agent-choice.ts";
import type { NotifyGasLimit } from "../engine/step-budget.ts";
import type { LlmGenerateResult } from "../llm/types.ts";

export type AgentInvokeContext = {
  clientId: string;
  input: string;
  stream: boolean;
  sendChunk: (text: string) => void;
  /** `engine.askStream` only: aborted by `engine.cancelStream`. The model call ends and the turn is not saved. */
  signal?: AbortSignal;
  sessionId?: string;
  agent?: string;
  /**
   * Devil's-advocate mode (`nimbus ask --devil`). Carried on the context rather than parsed
   * downstream, because TWO dispatchers reach this one handler — `agent.invoke` and
   * `engine.askStream` — and the flag has to survive both.
   */
  devil?: boolean;
  /**
   * `nimbus ask --at` (Phase 10 IC1): the instant, parsed and bounds-checked by `dispatchAgentInvoke`
   * (`-32602` for a bad or future value). The turn answers as the index stood then, with no live read and
   * no write. Absent on `engine.askStream`, which does not read `at` (a stated bound).
   */
  pointInTimeMs?: number;
  /**
   * Whether this turn may be offered the owner-registered user-MCP tools (`connector add --mcp
   * --model`, I42). Decided ONCE at the IPC entry from the live session's server-held
   * `ClientKind` (`USER_MCP_OFFER_BY_KIND` in `ipc/server/inline-handlers.ts`) — never from a
   * request param, and never re-derived downstream: `runAsk` has a non-IPC caller (ChatOps) whose
   * clientId is not a registered kind at all and would read as `unknown`.
   */
  offerUserMcpTools?: boolean;
  /**
   * Whether this turn may be offered the model's connector-write door (Phase 9.7). Decided ONCE at
   * the IPC entry from the session's server-held `ClientKind` (`CONNECTOR_WRITE_OFFER_BY_KIND` in
   * `ipc/server/inline-handlers.ts`: `cli` and `ui` only) — never from a request param.
   */
  offerConnectorWriteTools?: boolean;
  /**
   * Whether this turn may drive a computer-use session (I35, OR-MCU-1): decided ONCE at the IPC entry
   * from the session's server-held `ClientKind` (`COMPUTER_USE_OFFER_BY_KIND`, `cli` only).
   */
  offerComputerUse?: boolean;
  /**
   * Whether this turn may search the owner's folders by file name, decided ONCE at the IPC entry from
   * the session's server-held `ClientKind` (`FILE_SEARCH_OFFER_BY_KIND`, `cli` only today).
   */
  offerFileSearch?: boolean;
  /** The session id `nimbus ask --computer <id>` named. */
  computerSessionId?: string;
  /**
   * Set by `agent.invoke` only: writes a UNICAST `agent.gasLimitReached` to the session that
   * made the call when the agent step budget cut the turn short (`engine/step-budget.ts`). Never
   * a broadcast — the event describes one caller's turn.
   */
  notifyGasLimit?: NotifyGasLimit;
};

export type AgentInvokeResult = {
  reply: string;
  modelMeta?: LlmGenerateResult;
  /** Echo of the honoured `at` instant; absent when the request had none (and from an older gateway). */
  asOfMs?: number;
  /**
   * A client must not `session.append` this turn: the gateway already stored it, or (a file search)
   * it must never be stored.
   */
  turnSaved?: true;
  /**
   * Present only when the request named an `agent`: what it asked for, the agent that answered, and
   * whether the name was one the gateway knows. An unknown name answers as the default agent.
   */
  agentChoice?: AgentChoiceReport;
};

export type AgentInvokeHandler = (ctx: AgentInvokeContext) => Promise<AgentInvokeResult>;
