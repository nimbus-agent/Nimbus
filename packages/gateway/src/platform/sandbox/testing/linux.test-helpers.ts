import type { SandboxPolicy } from "../sandbox-policy.ts";

export const basePolicy = (perms: Partial<SandboxPolicy["permissions"]> = {}): SandboxPolicy => ({
  id: "test.ext",
  permissions: { network: [], filesystem: { read: [], write: [] }, ...perms },
});
