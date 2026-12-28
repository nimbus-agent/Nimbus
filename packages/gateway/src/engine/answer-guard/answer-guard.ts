import { shownItemUrls } from "../agent-request-context.ts";
import { knownUrls, urlsIn } from "./known-urls.ts";
import { AnswerTextFilter } from "./text-filter.ts";

/** What the model writes in one attempt, on its way to the reader. */
export interface GuardedStream {
  push(text: string): void;
  /** Sends what was held back. Called however the attempt ended, before anything else is sent. */
  end(): void;
}

/** One turn's text filter: the links it knows, for the streamed text and for the returned reply. */
export class AnswerGuard {
  private readonly known: ReadonlySet<string>;

  /**
   * `userText` is what the user wrote and nothing else: a workflow's prompt also holds the output of
   * its earlier steps, whose links the user never saw.
   */
  constructor(userText: string, contextUrls: readonly string[]) {
    this.known = knownUrls([...urlsIn(userText), ...contextUrls]);
  }

  /** Asked at each link: the agent's searches add items while it answers. */
  private readonly isKnown = (href: string): boolean =>
    this.known.has(href) || shownItemUrls().has(href);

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
}
