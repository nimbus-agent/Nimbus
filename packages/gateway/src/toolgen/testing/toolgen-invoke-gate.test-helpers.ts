import type { ToolgenInvokeDeps } from "../toolgen-invoke-gate.ts";

export const ARTIFACT = {
  toolId: "t1",
  inputSchema: {
    type: "object" as const,
    properties: { q: { type: "string" as const } },
    required: ["q"],
  },
  approvedHosts: ["api.example.com"],
};

export function deps(over: Partial<ToolgenInvokeDeps> = {}): ToolgenInvokeDeps {
  return {
    config: { enabled: true },
    enforced: { capabilitiesDisabled: new Set<string>() },
    registry: {
      savedTools: () => [{ toolId: "t1", artifact: ARTIFACT }],
    } as unknown as ToolgenInvokeDeps["registry"],
    spawn: async () => {
      throw new Error("spawn must not be reached in this test");
    },
    audit: () => {},
    // Default: no durable row at all, so an unknown tool id refuses with no reason attached. A
    // test that cares about the saved-but-disabled case overrides this.
    disabledReasonFor: () => null,
    confinementUnavailable: () => null,
    now: () => 1_000,
    ...over,
  } as ToolgenInvokeDeps;
}
