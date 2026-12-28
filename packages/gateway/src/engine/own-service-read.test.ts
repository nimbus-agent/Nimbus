import { describe, expect, test } from "bun:test";
import { DEPS_READ_ACTION_TYPE, isDepsReadActionType } from "./deps-read.ts";
import {
  investigateReadActionType,
  isInvestigateReadActionType,
  isOwnServiceReadStepType,
} from "./investigate-read.ts";
import { runbookReadActionType } from "./runbook-read.ts";

describe("read step action types", () => {
  test("an investigation read names its service, and a bare suffix is not one", () => {
    const type = investigateReadActionType("github");
    expect(type).toBe("github.investigate.read");
    expect(isInvestigateReadActionType(type)).toBe(true);
    expect(isInvestigateReadActionType(".investigate.read")).toBe(false);
    expect(isInvestigateReadActionType("github.issue.create")).toBe(false);
  });

  test("a runbook read and an investigation read are both held to their own service", () => {
    expect(isOwnServiceReadStepType(runbookReadActionType("github"))).toBe(true);
    expect(isOwnServiceReadStepType(investigateReadActionType("github"))).toBe(true);
    expect(isOwnServiceReadStepType(DEPS_READ_ACTION_TYPE)).toBe(false);
  });

  test("only the one deps read type is a deps read", () => {
    expect(isDepsReadActionType("github.deps.read")).toBe(true);
    expect(isDepsReadActionType("gitlab.deps.read")).toBe(false);
  });
});
