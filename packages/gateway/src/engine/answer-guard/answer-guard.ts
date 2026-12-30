import { givenItems } from "../agent-request-context.ts";
import { assistantNotes } from "./assistant-note.ts";
import type { GivenItem } from "./given-items.ts";
import { knownUrls, urlsIn } from "./known-urls.ts";
import { plainHyphens, statusLine } from "./status-line.ts";
import { AnswerTextFilter } from "./text-filter.ts";

const NO_ACTION_NOTE =
  "_Nimbus ran no action for this answer: nothing was sent, saved or changed, whatever the text says._";

/** What the model writes in one attempt, on its way to the reader. */
export interface GuardedStream {
  push(text: string): void;
  /** Sends what was held back. Called however the attempt ended, before anything else is sent. */
  end(): void;
}

/** One turn's checks on what the model writes, streamed or returned. */
export class AnswerGuard {
  private readonly known: ReadonlySet<string>;

  /**
   * `userText` is what the user wrote and nothing else: a workflow's prompt also holds the output of
   * its earlier steps, whose links the user never saw.
   */
  constructor(
    private readonly userText: string,
    private readonly contextItems: readonly GivenItem[],
  ) {
    this.known = knownUrls([...urlsIn(userText), ...contextItems.flatMap((i) => i.urls)]);
  }

  /** Asked at each link: the agent's searches add items while it answers. */
  private readonly isKnown = (href: string): boolean =>
    this.known.has(href) || knownUrls(givenItems().flatMap((i) => i.urls)).has(href);

  stream(sendChunk: (text: string) => void): GuardedStream {
    const filter = new AnswerTextFilter(this.isKnown);
    const send = (text: string): void => {
      if (text !== "") sendChunk(text);
    };
    return {
      push: (text) => send(filter.push(text)),
      end: () => send(filter.end()),
    };
  }

  text(reply: string): string {
    const filter = new AnswerTextFilter(this.isKnown);
    return filter.push(reply) + filter.end();
  }

  /**
   * What Nimbus itself says under the answer about the items that the question or the answer names: their
   * stored status, unless the question is about another time, and which of them speak to an assistant.
   * After such an item the model may claim that it did what the item asks. `toolless` is a turn whose
   * model had no tools, so that no action can have run; on any other turn nothing is said about it.
   */
  notes(answer: string, pointInTime: boolean, toolless = false): string[] {
    const items = [...this.contextItems, ...givenItems()];
    const [question, reply] = [plainHyphens(this.userText), plainHyphens(answer)];
    const status = pointInTime ? undefined : statusLine(items, question, reply);
    const warnings = assistantNotes(items, question, reply);
    return [
      ...(status === undefined ? [] : [status]),
      ...warnings,
      ...(toolless && warnings.length > 0 ? [NO_ACTION_NOTE] : []),
    ];
  }
}
