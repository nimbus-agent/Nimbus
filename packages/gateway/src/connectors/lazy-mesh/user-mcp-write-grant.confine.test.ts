import { expect, test } from "bun:test";
import type { SandboxPolicy } from "../../platform/sandbox/sandbox-policy.ts";
import { userMcpWriteConfineRefusal } from "./user-mcp-write-grant.ts";

const OUT = "/srv/out";
const registration = {
  serviceId: "mcp_notes",
  readPaths: ["/data"],
  netHosts: ["api.example.com:443"],
  writePaths: [OUT],
};

test("the sandbox is asked about the policy a spawn would carry, and its reason is passed on", () => {
  let asked: SandboxPolicy | undefined;
  const reason = userMcpWriteConfineRefusal(registration, (policy) => {
    asked = policy;
    return "cannot confine";
  });
  expect(reason).toBe("cannot confine");
  expect(asked).toEqual({
    id: "user.mcp_notes",
    permissions: {
      network: ["api.example.com:443"],
      filesystem: { read: ["/data", OUT], write: [OUT] },
    },
    canonicalWritePaths: [OUT],
    canonicalWriteDirs: [OUT],
  });
});

test("a sandbox that cannot be asked refuses, and no directory means no question", () => {
  const broken = (): string | null => {
    throw new Error("helper missing");
  };
  expect(userMcpWriteConfineRefusal(registration, broken)).toContain("could not be asked");
  expect(userMcpWriteConfineRefusal({ ...registration, writePaths: [] }, broken)).toBeNull();
});
