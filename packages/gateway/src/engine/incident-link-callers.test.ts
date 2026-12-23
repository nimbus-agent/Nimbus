// Phase 10 IC4 task 4: nothing a caller sends can become an incident link. The link is a top-level field
// of an in-process PlannedAction that only `incident/incident-link-mint.ts` constructs (static D46(e)).
//
// Census of the sites that build a PlannedAction from caller input (recorded in the PR description): the
// IPC and ChatOps sites name ONLY `type` and `payload` (`ipc/server/dispatchers.ts` tribal capture and the
// plan runner, `platform/assemble.ts` in-chat tribal capture, `chatops/chatops-boot.ts`), the model door
// and the MCP act door build the action field by field (`engine/connector-write-agent-tools.ts`,
// `mcp-sink/capture-act.ts` through `ipc/capture-rpc.ts` and `ipc/approvals-rpc.ts`), the workflow step
// builds it from the owner's saved workflow (`automation/workflow-write-step.ts`), and the planner's
// actions are hard-coded. None copies an unknown top-level key from a request, so there is no method to
// refuse an `incident` param on (a refusal would be dead code); a payload-nested `incident` is inert
// (executor-incident-link.test.ts 2.7 and 4.4). These pins keep it that way.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(import.meta.dir, "..");

function strip(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.includes("test-helpers"))
      out.push(p);
  }
  return out;
}

const read = (rel: string): string => strip(readFileSync(join(SRC, rel), "utf8"));

describe("4.3 the doors never build an action with an incident link", () => {
  // The model door is `engine/connector-write-agent-tools.ts` and the modules of its folder.
  const doorModules = walk(join(SRC, "engine", "connector-write-agent-tools")).map((f) =>
    relative(SRC, f).split("\\").join("/"),
  );
  test("the model door's folder is found", () => {
    expect(doorModules.length).toBeGreaterThan(0);
  });
  for (const rel of [
    "engine/connector-write-agent-tools.ts",
    ...doorModules,
    "ipc/capture-rpc.ts",
    "ipc/approvals-rpc.ts",
    "mcp-sink/capture-act.ts",
    "automation/workflow-write-step.ts",
    "engine/user-mcp-agent-tools.ts",
    "chatops/chatops-boot.ts",
    // Where the ChatOps door builds its action.
    "chatops/chatops-boot/router-factory.ts",
  ]) {
    test(`${rel} names no incident link`, () => {
      const link = /\bincident\s*:|\.incident\b|incidentLink|IncidentLink/;
      expect(read(rel)).not.toMatch(link);
      // The ChatOps boot is a split module: every module of it is part of that door.
      if (rel === "chatops/chatops-boot.ts") {
        const parts = walk(join(SRC, "chatops", "chatops-boot"));
        expect(parts.length).toBeGreaterThan(0);
        for (const part of parts) expect(strip(readFileSync(part, "utf8")), part).not.toMatch(link);
      }
    });
  }
});

describe("4.1 census: only eight files touch an action's incident link", () => {
  test("a non-test source file that mentions both PlannedAction and an incident link is on the list", () => {
    const hits = walk(SRC)
      .filter((f) => {
        const s = strip(readFileSync(f, "utf8"));
        // Not a link: FireHydrant's action types, `firehydrant.incident.close`.
        return (
          /\bPlannedAction\b/.test(s) &&
          /\bIncidentLink\b|\bincident\s*:|(?<!"firehydrant)\.incident\b/.test(s)
        );
      })
      .map((f) => relative(SRC, f).split("\\").join("/"))
      .sort();
    expect(hits).toEqual([
      "egress/egress-record.ts",
      "engine/executor.ts",
      "engine/incident-link.ts",
      "engine/types.ts",
      // Phase 10 IC9b: the owner's incident update send, a linked owner action (static D46(e)).
      "incident-update/update-send.ts",
      // Phase 10 IC5a: the one module that builds an engine-proposed action (static D46(c)) sets the link.
      "incident/remediation.ts",
      // S4 ruling 9: the owner's live investigation read, a linked read action (static D46(e), D46(h)).
      "investigation/investigation-live.ts",
      // Phase 10 IC7a: the owner's post-mortem push, the first producer of a linked action (static D46(e)).
      "postmortem/postmortem-push.ts",
    ]);
  });
});
