import type { BriefSynthesizerLlm } from "../brief-synthesis.ts";
import type { Report } from "../brief-types.ts";
import { pollBriefUntilTerminal } from "../poll-until-terminal.ts";

export type CreateOk = { id: string; status: string; expected: number };
export type SourceOk = { accepted: boolean; received: number; expected: number };
export type RunOk = { status: string };
export type SaveOk = { itemId: string };
export type GetOk = { status: string; report?: Report; failureReason?: string };
export type ErrorBody = { error: string; hint?: string; detail?: string };

export function must<T>(v: T | undefined, what: string): T {
  if (v === undefined) throw new Error(`expected ${what} to be defined`);
  return v;
}

export async function postJson(url: string, token: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

export async function postNoBody(url: string, token: string): Promise<Response> {
  return fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}` } });
}

export async function pollUntilTerminal(base: string, token: string, id: string): Promise<GetOk> {
  return (await pollBriefUntilTerminal(base, token, id)) as GetOk;
}

/**
 * A stub that never talks to a real provider. It reads the source tokens (S1, S2, ...)
 * straight out of the prompt's `<tool_output>` envelope and cites every one of them —
 * this is what lets the "citations resolve to fed sources" assertions hold for any
 * feed-order/count combination the tests below construct.
 */
export function citeAllLlm(): BriefSynthesizerLlm {
  return {
    generateJson: async (prompt: string) => {
      const tokens = [
        ...new Set([...prompt.matchAll(/"token":"(S\d+)"/g)].map((m) => must(m[1], "token match"))),
      ];
      const findings = tokens.map((t, i) => ({
        text: `Finding ${i + 1} supported by ${t}.`,
        refs: [t],
      }));
      return Promise.resolve({
        text: JSON.stringify({
          summary:
            tokens.length > 0
              ? "Synthesized summary citing the fed sources."
              : "No sources were cited.",
          findings,
          conflicts: [],
          gaps: [],
        }),
        model: "stub-cite-all",
        remote: false,
      });
    },
  };
}
