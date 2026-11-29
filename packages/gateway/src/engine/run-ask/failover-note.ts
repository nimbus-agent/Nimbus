import { FAILOVER_NOTE_PREFIX, failoverNote } from "../../llm/route-failover.ts";

/**
 * The failover disclosure for a turn answered WITHOUT a model reply (a planned action ran), where
 * the only model call was the classifier: the question text still went to the fallback route, so
 * the owner is told, streamed and in the reply, exactly as the conversational answer path does
 * (`run-conversational-agent.ts`). `route.fallbackFrom` is set only when the classifier call came
 * from a fallback route. Idempotent: a reply that already carries the note (a tool fallback that
 * went on to answer conversationally) is returned unchanged.
 */
export function withClassifierFailoverNote<R extends { reply: string }>(
  p: { readonly stream: boolean; readonly sendChunk: (text: string) => void },
  route:
    | {
        readonly provider: string;
        readonly model: string;
        readonly isLocal: boolean;
        readonly fallbackFrom?: string;
      }
    | undefined,
  out: R,
): R {
  if (route?.fallbackFrom === undefined || out.reply.includes(FAILOVER_NOTE_PREFIX)) return out;
  const note = failoverNote(route.fallbackFrom, route);
  if (p.stream) p.sendChunk(`\n\n${note}\n`);
  return { ...out, reply: `${out.reply}\n\n${note}` };
}
