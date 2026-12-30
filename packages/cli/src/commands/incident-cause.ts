import type { IPCClient } from "../ipc-client/index.ts";
import { safeText } from "../lib/safe-text.ts";

/**
 * The one question of `nimbus incident postmortem`: which of the listed deployments was the cause. The numbers
 * are those of the gateway's list, which no mark and no later undoing moves. A new version of the record may
 * change the list, so what was marked is always printed by its title.
 */

export type CauseCandidate = {
  readonly deploymentId: string;
  readonly title: string;
  readonly service: string;
  readonly group: "own" | "dependency";
  readonly minutesBefore: number;
  readonly undoneAfterwards: boolean;
};

type MarkedAt = {
  readonly recordVersion: number;
  readonly decidedAtMs: number;
  /** The record has changed since the mark. */
  readonly olderVersion: boolean;
};
export type CauseMark =
  | (MarkedAt & { readonly verdict: "deployment"; readonly deploymentId: string })
  | (MarkedAt & { readonly verdict: "none" });

/** `unsure` removes a mark, `keep` changes nothing, `stop` ends the command. */
export type CauseAnswer = { readonly deploymentId: string } | "none" | "unsure" | "keep" | "stop";
export type CauseFlag = number | "none" | "unsure";

export type AskCause = (
  list: readonly CauseCandidate[],
  mark: CauseMark | null,
) => Promise<CauseAnswer>;

const TITLE_MAX = 80;

const titleOf = (c: CauseCandidate): string => safeText(c.title).slice(0, TITLE_MAX);

function entryText(c: CauseCandidate, index: number): string {
  const undone = c.undoneAfterwards ? ", undone afterwards" : "";
  const service = safeText(c.service).slice(0, TITLE_MAX);
  return `${String(index + 1)}. ${titleOf(c)}, ${service}, ${String(c.minutesBefore)} min before the alert${undone}`;
}

const listLines = (list: readonly CauseCandidate[]): string[] =>
  list.map((c, i) => `  ${entryText(c, i)}`);

/** How to mark without a new draft; nothing when no deployment is listed. */
export function howToMark(list: readonly CauseCandidate[] | null | undefined): string {
  if (list === null || list === undefined || list.length === 0) return "";
  const how =
    "To mark the cause and leave the file as it is, pass --cause <number>, none or unsure:";
  return `${[how, ...listLines(list)].join("\n")}\n`;
}

/** The value of `--cause`; `undefined` is a usage error. */
export function parseCauseFlag(v: string): CauseFlag | undefined {
  if (v === "none" || v === "unsure") return v;
  return /^[1-9]\d{0,3}$/.test(v) ? Number(v) : undefined;
}

/** A text says what is wrong with the number. */
export function causeFromFlag(
  v: CauseFlag,
  list: readonly CauseCandidate[],
): Exclude<CauseAnswer, "keep" | "stop"> | { readonly wrong: string } {
  if (typeof v === "string") return v;
  const chosen = list[v - 1];
  if (chosen !== undefined) return { deploymentId: chosen.deploymentId };
  return { wrong: [`There is no number ${String(v)} in the list:`, ...listLines(list)].join("\n") };
}

type SelectOptions = {
  readonly message: string;
  readonly options: { value: string; label: string }[];
  readonly initialValue: string;
};

/** Where the question starts: at the mark, so that Enter never changes it; without one at "not sure". */
function startAt(list: readonly CauseCandidate[], mark: CauseMark | null): string {
  if (mark === null) return "unsure";
  if (mark.verdict === "none") return "none";
  const at = list.findIndex((c) => c.deploymentId === mark.deploymentId);
  return at === -1 ? "keep" : String(at);
}

/** `select` and `isCancel` are clack's. */
export function askCauseWith(
  select: (o: SelectOptions) => Promise<unknown>,
  isCancel: (v: unknown) => boolean,
): AskCause {
  return async (list, mark) => {
    const initialValue = startAt(list, mark);
    const picked = await select({
      message: "Which of these deployments was the cause?",
      initialValue,
      options: [
        ...(initialValue === "keep"
          ? [
              {
                value: "keep",
                label: "Keep the mark on a deployment that is no longer listed",
              },
            ]
          : []),
        ...list.map((c, i) => ({ value: String(i), label: entryText(c, i) })),
        { value: "none", label: "None of these" },
        {
          value: "unsure",
          label: mark === null ? "Not sure yet" : "Not sure any more: remove the mark",
        },
      ],
    });
    // Ctrl+C gives the same, and must neither ask a model nor write over an edited draft.
    if (isCancel(picked)) return "stop";
    if (picked === "none" || picked === "unsure") return picked;
    const chosen = list[Number(picked)];
    return chosen === undefined ? "keep" : { deploymentId: chosen.deploymentId };
  };
}

/** What the draft's reply says about the list; both are absent on an older gateway. */
export type Marking = {
  readonly recordId: string;
  readonly version: number;
  readonly candidates?: readonly CauseCandidate[] | null;
  readonly mark?: CauseMark | null;
};

function changesNothing(answer: Exclude<CauseAnswer, "stop">, mark: CauseMark | null): boolean {
  if (answer === "keep") return true;
  if (answer === "unsure") return mark === null;
  if (mark === null || mark.olderVersion) return false;
  return answer === "none"
    ? mark.verdict === "none"
    : mark.verdict === "deployment" && mark.deploymentId === answer.deploymentId;
}

function storedText(answer: CauseAnswer, list: readonly CauseCandidate[]): string {
  if (typeof answer === "string") {
    return answer === "none" ? "Marked: none of these." : "The mark is removed.";
  }
  const chosen = list.find((c) => c.deploymentId === answer.deploymentId);
  return `Marked: ${chosen === undefined ? safeText(answer.deploymentId) : titleOf(chosen)}.`;
}

/** The flag, where there is one, answers instead of the question. */
type HowToAnswer = { readonly flag: CauseFlag | undefined; readonly ask: AskCause | undefined };

export type MarkResult =
  | { readonly kind: "unchanged" }
  | { readonly kind: "stored"; readonly text: string }
  | { readonly kind: "wrong"; readonly text: string };

async function answerFor(
  list: readonly CauseCandidate[],
  mark: CauseMark | null,
  how: HowToAnswer,
): Promise<CauseAnswer | { readonly wrong: string }> {
  if (how.flag !== undefined) return causeFromFlag(how.flag, list);
  return how.ask === undefined ? "keep" : how.ask(list, mark);
}

/** Gets the answer, from `--cause` or by asking, and has the gateway store it. */
export async function markCause(
  c: Pick<IPCClient, "call">,
  r: Marking,
  how: HowToAnswer,
): Promise<MarkResult> {
  const list = r.candidates ?? [];
  // A mark can always be removed, also when nothing is listed any more.
  const removes = how.flag === "unsure" && r.candidates !== undefined;
  if (list.length === 0 && !removes) {
    if (how.flag === undefined) return { kind: "unchanged" };
    const text =
      r.candidates === undefined
        ? "--cause: the running gateway is older than this command; restart it (nimbus stop, then nimbus start)."
        : "No deployment is listed for this incident, so there is nothing to mark.";
    return { kind: "wrong", text };
  }
  const mark = r.mark ?? null;
  const answer = await answerFor(list, mark, how);
  if (typeof answer === "object" && "wrong" in answer) return { kind: "wrong", text: answer.wrong };
  if (answer === "stop") {
    return { kind: "wrong", text: "Stopped: nothing was marked and nothing was written." };
  }
  if (changesNothing(answer, mark)) return { kind: "unchanged" };
  await c.call("incident.causeSet", { id: r.recordId, version: r.version, cause: answer });
  return { kind: "stored", text: storedText(answer, list) };
}
