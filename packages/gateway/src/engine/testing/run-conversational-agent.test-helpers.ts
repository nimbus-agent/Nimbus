export async function* mockAgentTextDeltaStream() {
  yield { type: "text-delta" as const, payload: { text: "a" } };
  yield { type: "text-delta" as const, payload: { text: "b" } };
}
