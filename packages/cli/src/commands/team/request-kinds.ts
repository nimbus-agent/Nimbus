/**
 * The kinds of question a colleague can send (the chat bot shares one of them): how each reads at this
 * terminal, and how it is answered. The words in it are partly the colleague's own, so everything goes
 * through `stripTerminalText`. A gateway older than this program sends fewer fields; the lines then say
 * what it cannot tell.
 */

import { stringArrayOrEmpty } from "../../lib/approval-broadcast.ts";
import { localDateTime } from "../../lib/local-time.ts";
import { stripTerminalText } from "../../lib/strip-terminal-text.ts";

type Params = Record<string, unknown>;

export interface RequestKind {
  /** The method that answers it, and what the answer carries besides the id and the decision. */
  readonly respond: string;
  readonly more?: Readonly<Record<string, unknown>>;
  /** The command that answers one by its id. */
  readonly command?: (id: string) => string;
  /** The question, line by line: who asks, why, and what a yes does. */
  readonly lines: (p: Params) => string[];
}

/** A field as text that is safe for the terminal; empty when it is missing or no text. */
function text(p: Params, key: string): string {
  const value = p[key];
  return typeof value === "string" ? stripTerminalText(value) : "";
}

/** In quotes that a quote inside cannot close. */
const quoted = (p: Params, key: string): string => JSON.stringify(text(p, key));

/** Text of several lines, each of them safe for the terminal and indented. */
const indented = (block: string): string[] =>
  block.split("\n").map((line) => `  ${stripTerminalText(line)}`);

function who(p: Params): string {
  const peerId = text(p, "peerId");
  return peerId === "" ? "A colleague" : `Colleague ${peerId}`;
}

/** Who a request comes from, for a line that only mentions it. */
export function askerOf(p: Params): string {
  return p["source"] === "chat" ? "the team chat" : text(p, "peerId") || "a colleague";
}

const reason = (p: Params): string =>
  text(p, "purpose") === "" ? "They gave no reason." : `Their reason: ${quoted(p, "purpose")}`;

/** The only name an answer from this computer counts in; the released gateway insists on it. */
const AS_SELF = { peerId: "self" };

const ERASE_PREFIX = "gdpr-purge:";

function eraseLines(p: Params): string[] {
  const user = JSON.stringify(text(p, "namespace").replace(ERASE_PREFIX, ""));
  return [
    `${who(p)} asks you to erase what the user ${user} contributed.`,
    "A yes takes back every namespace grant of this colleague and sends them a signed record. Nothing else is deleted.",
  ];
}

function namespaceLines(p: Params): string[] {
  if (p["role"] === "purge") return eraseLines(p);
  return [
    `${who(p)} asks to read the shared namespace ${quoted(p, "namespace")}.`,
    reason(p),
    "A yes shares every item in it: title, up to 280 characters of text, kind, date and id (which can be a file path).",
    "It also shares the list of past team requests.",
    "Your answer, yes or no, also covers their later requests for this namespace until the gateway restarts.",
  ];
}

/** What the command is given; the gateway names the first ten symbols and says how many there are. */
function givenLine(p: Params): string {
  const names = stringArrayOrEmpty(p["changedSurface"]).map(stripTerminalText);
  const count = typeof p["changedCount"] === "number" ? p["changedCount"] : names.length;
  if (count === 0) return "It is given the ref.";
  const rest = count > names.length ? ` and ${String(count - names.length)} more` : "";
  const what =
    count === 1 ? "the name of 1 changed symbol" : `the names of ${String(count)} changed symbols`;
  return `It is given the ref and ${what}: ${names.join(", ")}${rest}`;
}

function preflightLines(p: Params): string[] {
  const command = text(p, "command");
  const runs =
    command === ""
      ? [
          "A yes runs the command that your nimbus.toml names for it. This gateway cannot tell which.",
        ]
      : [
          "A yes runs this command from your nimbus.toml:",
          `  ${command}   (in ${text(p, "cwd")})`,
          givenLine(p),
        ];
  return [
    `${who(p)} asks for a preflight check of ${text(p, "ref")} in ${quoted(p, "namespace")}.`,
    reason(p),
    ...runs,
    "They learn whether it passed, its exit code, or that it ran out of time. Its output stays here.",
  ];
}

/** Long inputs fill the screen, so what they belong to is said again after them. */
function inputLines(p: Params, tool: string): string[] {
  const inputs = typeof p["inputs"] === "string" ? p["inputs"] : "";
  if (!inputs.includes("\n")) return [`Inputs: ${stripTerminalText(inputs)}`];
  const last = `These were the inputs for ${tool}, from ${askerOf(p)}.`;
  return ["Inputs:", ...indented(inputs), last];
}

function voteLines(p: Params): string[] {
  const tool = text(p, "toolId");
  if (tool === "")
    return ["A colleague asks for your vote, but this gateway cannot tell what for."];
  const people = typeof p["approversNeeded"] === "number" ? p["approversNeeded"] : 1;
  return [
    `${who(p)} asks to run ${tool} with the team credential ${quoted(p, "entry")}.`,
    reason(p),
    ...inputLines(p, tool),
    people === 1
      ? "One yes is enough, so yours decides."
      : `${String(people)} people must say yes. Nimbus has no way yet for colleagues to vote from their own computers, so your yes alone is not enough. A no ends it now.`,
  ];
}

function decisionLines(p: Params): string[] {
  if (p["source"] === "delegated") {
    return [
      `${who(p)} asks you to decide for them: ${text(p, "actionType")}`,
      "Only the type of the action is known here, not its content. A yes lets it run on their computer.",
    ];
  }
  const prompt = typeof p["prompt"] === "string" ? p["prompt"] : "";
  return [
    p["source"] === "chat"
      ? "An action requested in the team chat needs your approval:"
      : "An action needs your approval:",
    ...indented(prompt),
  ];
}

function freeBusyLines(p: Params): string[] {
  const when = (key: string): string => {
    const ms = p[key];
    return typeof ms === "number" ? localDateTime(ms) : "?";
  };
  return [
    `${who(p)} asks when you are free between ${when("fromMs")} and ${when("toMs")}.`,
    "They learn only which 30-minute blocks are busy: no titles, attendees or places.",
  ];
}

/** By the method the gateway sends a request under. */
export const REQUEST_KINDS: Readonly<Record<string, RequestKind>> = {
  "federation.consentRequest": {
    respond: "federation.consentRespond",
    command: (id) => `nimbus team consent ${id} approve|deny`,
    lines: namespaceLines,
  },
  "federation.preflightRequest": {
    respond: "federation.preflightRespond",
    command: (id) => `nimbus preflight approve|deny ${id}`,
    lines: preflightLines,
  },
  "federation.scheduleRequest": {
    respond: "scheduling.respond",
    // The prompt at this terminal is a person answering.
    more: { answerSource: "human" },
    lines: freeBusyLines,
  },
  "federation.quorumRequest": {
    respond: "federation.quorumRespond",
    more: AS_SELF,
    command: (id) => `nimbus team approve|deny ${id}`,
    lines: voteLines,
  },
  "federation.approvalRequest": {
    respond: "federation.approvalRespond",
    more: AS_SELF,
    command: (id) => `nimbus team approve|deny ${id}`,
    lines: decisionLines,
  },
};
