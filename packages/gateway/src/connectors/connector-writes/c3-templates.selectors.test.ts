import { describe, expect, test } from "bun:test";
import {
  selectFlagsmithState,
  selectLaunchdarklyRollout,
  selectLaunchdarklyToggle,
} from "./flags.ts";
import { selectJiraOpsAlert } from "./incident.ts";
import { CLEAN, fieldMap, ldState, mcp, rowOf } from "./testing/c3-templates.test-helpers.ts";

describe("C3 selectors", () => {
  test("LaunchDarkly toggle: on now, the change, off variation and fallthrough, built from projectFlagState", () => {
    const reply = mcp(ldState("production"));
    expect(fieldMap(selectLaunchdarklyToggle(reply, { on: false }))).toEqual({
      "On now": "true",
      Change: "turns it OFF (it is on now)",
      "Off variation": "Control (v-a)",
      "Fallthrough now": "rollout",
    });
    expect(fieldMap(selectLaunchdarklyToggle(reply, { on: true }))["Change"]).toBe(
      "no change (already on)",
    );
    const staging = ldState("staging");
    const f = fieldMap(selectLaunchdarklyToggle(staging, { on: true }));
    expect(f["On now"]).toBe("false");
    expect(f["Change"]).toBe("turns it ON (it is off now)");
    expect(f["Fallthrough now"]).toBe("single variation Treatment (v-b)");
    expect(fieldMap(selectLaunchdarklyToggle(staging, { on: false }))["Change"]).toBe(
      "no change (already off)",
    );
    // no boolean `on` in the request: no Change line
    expect(Object.hasOwn(fieldMap(selectLaunchdarklyToggle(staging, {})), "Change")).toBe(false);
  });

  test("LaunchDarkly: a reply without a boolean `on` throws (the prompt reads unavailable)", () => {
    expect(() => selectLaunchdarklyToggle({ variations: [] }, { on: true })).toThrow();
    expect(() => selectLaunchdarklyToggle("nope", { on: true })).toThrow();
    expect(() => selectLaunchdarklyRollout({ on: "yes" }, { weights: [] })).toThrow();
  });

  test("a variation with no name shows its value; with neither, its id; never 'undefined'", () => {
    const reply = ldState("production", (r) => {
      r.variations = [
        { _id: "v-a", name: undefined as unknown as string, value: "blue" as unknown as boolean },
        { _id: "v-b", name: "", value: undefined as unknown as boolean },
      ];
      return r;
    });
    const f = selectLaunchdarklyToggle(reply, { on: true });
    const text = JSON.stringify(f);
    expect(text).not.toContain("undefined");
    expect(fieldMap(f)["Off variation"]).toBe("blue (v-a)");
    const rollout = selectLaunchdarklyRollout(reply, {
      weights: [
        { variationId: "v-a", percent: 10 },
        { variationId: "v-b", percent: 90 },
      ],
    });
    expect(JSON.stringify(rollout)).not.toContain("undefined");
    expect(fieldMap(rollout)["v-b (v-b)"]).toBe("now 50% -> 90%");
  });

  test("rollout: every variation by name with now -> new, the total, and the environment's state", () => {
    const f = selectLaunchdarklyRollout(
      mcp(ldState("production")),
      CLEAN.launchdarkly_flag_rollout_set,
    );
    expect(f.slice(0, 2)).toEqual([
      { label: "Control (v-a)", value: "now 50% -> 40%" },
      { label: "Treatment (v-b)", value: "now 50% -> 60%" },
    ]);
    const m = fieldMap(f);
    expect(m["Total in this request"]).toBe("100%");
    expect(m["On now"]).toBe("true");
    expect(m["Off variation"]).toBe("Control (v-a)");
    expect(m["Fallthrough now"]).toBe("rollout");
    expect(m["Version"]).toBe("12");
  });

  test("rollout: from a single-variation fallthrough the chosen one is 100% now and the rest 0%", () => {
    const m = fieldMap(
      selectLaunchdarklyRollout(ldState("staging"), CLEAN.launchdarkly_flag_rollout_set),
    );
    expect(m["Control (v-a)"]).toBe("now 0% -> 40%");
    expect(m["Treatment (v-b)"]).toBe("now 100% -> 60%");
    expect(m["Fallthrough now"]).toBe("single variation Treatment (v-b)");
  });

  test("rollout: a variation the request omits reads NOT IN THIS REQUEST; an unknown id reads UNKNOWN", () => {
    const omitted = fieldMap(
      selectLaunchdarklyRollout(ldState(), {
        weights: [{ variationId: "v-a", percent: 100 }],
      }),
    );
    expect(omitted["Control (v-a)"]).toBe("now 50% -> 100%");
    expect(omitted["Treatment (v-b)"]).toBe("now 50% -> NOT IN THIS REQUEST");
    const unknown = selectLaunchdarklyRollout(ldState(), {
      weights: [
        { variationId: "v-a", percent: 50 },
        { variationId: "v-zzz", percent: 50 },
      ],
    });
    expect(unknown).toContainEqual({
      label: "UNKNOWN variation id v-zzz",
      value: "requested 50%, but the flag has no such variation",
    });
  });

  test("rollout: a malformed weights value does not throw and shows no invented percentage", () => {
    for (const weights of [
      undefined,
      "x",
      [null, 3, { variationId: 5 }],
      [{ variationId: "v-a" }],
    ]) {
      const f = selectLaunchdarklyRollout(ldState(), { weights });
      expect(JSON.stringify(f), String(weights)).not.toContain("undefined");
      expect(fieldMap(f)["Control (v-a)"], String(weights)).toMatch(
        /NOT IN THIS REQUEST|not a number/,
      );
    }
  });

  test("rollout: values are capped by excerptHead", () => {
    const long = "n".repeat(5000);
    const reply = ldState("production", (r) => {
      r.variations = [
        { _id: "v-a", name: long, value: false },
        { _id: "v-b", name: "B", value: true },
      ];
      return r;
    });
    const f = selectLaunchdarklyToggle(reply, { on: true });
    expect(fieldMap(f)["Off variation"]).toContain("more characters not shown");
  });

  const FS = {
    environment_default: { enabled: false, value: { type: "string", value: "blue" } },
    segment_overrides: [{ segment: 1 }, { segment: 2 }],
  };

  test("Flagsmith: enabled now, typed value, segment overrides (not changed), and the change", () => {
    expect(fieldMap(selectFlagsmithState(mcp(FS), { enabled: true }))).toEqual({
      "Enabled now": "false",
      Change: "turns it ON (it is off now)",
      "Value now": "string blue",
      "Segment overrides": "2 (not changed by this write)",
    });
    expect(fieldMap(selectFlagsmithState(FS, { enabled: false }))["Change"]).toBe(
      "no change (already off)",
    );
    const on = {
      ...FS,
      environment_default: { enabled: true, value: { type: "integer", value: 7 } },
    };
    const f = fieldMap(selectFlagsmithState(on, { enabled: false }));
    expect(f["Change"]).toBe("turns it OFF (it is on now)");
    expect(f["Value now"]).toBe("integer 7");
  });

  test("Flagsmith: a request that carries a value says the value will be set, and names a type change", () => {
    const same = fieldMap(
      selectFlagsmithState(FS, { enabled: false, value: { type: "string", value: "green" } }),
    );
    expect(same["Change"]).toBe("no change (already off); sets the value to string green");
    expect(same["Value now"]).toBe("string blue");
    const typed = fieldMap(
      selectFlagsmithState(FS, { enabled: true, value: { type: "integer", value: "7" } }),
    );
    expect(typed["Change"]).toBe(
      "turns it ON (it is off now); sets the value to integer 7 (the type changes from string to integer)",
    );
    const unknownNow = fieldMap(
      selectFlagsmithState(
        { environment_default: { enabled: true, value: 5 }, segment_overrides: [] },
        { enabled: true, value: { type: "boolean", value: "true" } },
      ),
    );
    expect(unknownNow["Change"]).toContain(
      "sets the value to boolean true (the current type is unknown)",
    );
    // No value in the request: the Change line is the switch alone.
    expect(fieldMap(selectFlagsmithState(FS, { enabled: true }))["Change"]).toBe(
      "turns it ON (it is off now)",
    );
  });

  test("Flagsmith: the reader declares value, so the select sees it", () => {
    expect(rowOf("flagsmith_feature_state_set").before?.argKeys).toContain("value");
  });

  test("Flagsmith: an unexpected value shape never throws; it shows the raw JSON excerpt or unknown", () => {
    const odd = fieldMap(
      selectFlagsmithState(
        { environment_default: { enabled: true, value: ["a", { b: 1 }] }, segment_overrides: [] },
        { enabled: true },
      ),
    );
    expect(odd["Value now"]).toBe('["a",{"b":1}]');
    expect(odd["Segment overrides"]).toBe("0 (not changed by this write)");
    const none = fieldMap(
      selectFlagsmithState({ environment_default: { enabled: true } }, { enabled: true }),
    );
    expect(none["Value now"]).toBe("unknown");
    expect(none["Segment overrides"]).toBe("unknown");
    const longRaw = fieldMap(
      selectFlagsmithState(
        {
          environment_default: {
            enabled: true,
            value: { type: "string", value: "z".repeat(5000) },
          },
        },
        {},
      ),
    );
    expect(longRaw["Value now"]).toContain("more characters not shown");
  });

  test("Flagsmith: segmentOverridesNotShown is counted, not hidden", () => {
    const f = fieldMap(
      selectFlagsmithState(
        {
          ...FS,
          segment_overrides: new Array(50).fill({ segment: 1 }),
          segmentOverridesNotShown: 7,
        },
        { enabled: true },
      ),
    );
    expect(f["Segment overrides"]).toBe("50 (not changed by this write) (7 more not shown)");
  });

  test("Flagsmith: a reply without environment_default throws (the prompt reads unavailable)", () => {
    expect(() => selectFlagsmithState({ segment_overrides: [] }, { enabled: true })).toThrow();
    expect(() => selectFlagsmithState({ environment_default: "x" }, { enabled: true })).toThrow();
    expect(() => selectFlagsmithState("nope", {})).toThrow();
  });

  const ALERT = {
    id: "abc-123",
    tinyId: "42",
    message: "CPU high on db-1",
    status: "open",
    acknowledged: false,
    priority: "P2",
    source: "datadog",
    count: 3,
    responders: [{ type: "user", id: "RESPONDER-ID-XYZ" }],
  };

  test("alert: message, status, acknowledged, priority, source, count; never the responders", () => {
    const f = fieldMap(selectJiraOpsAlert(mcp(ALERT)));
    expect(f).toEqual({
      Message: "CPU high on db-1",
      Status: "open",
      Acknowledged: "no",
      Priority: "P2",
      Source: "datadog",
      Count: "3",
    });
    expect(JSON.stringify(f)).not.toContain("RESPONDER-ID");
  });

  test("alert: an already closed or already acknowledged alert says so (shown, not blocked)", () => {
    expect(fieldMap(selectJiraOpsAlert({ ...ALERT, status: "closed" }))["Note"]).toBe(
      "Already closed: acknowledging or closing it again changes nothing",
    );
    expect(
      fieldMap(selectJiraOpsAlert({ ...ALERT, status: "acked", acknowledged: true }))["Note"],
    ).toBe("Already acknowledged: acknowledging it again changes nothing (it can still be closed)");
    expect(
      Object.hasOwn(fieldMap(selectJiraOpsAlert({ ...ALERT, status: "snoozed" })), "Note"),
    ).toBe(false);
  });

  test("alert: no message throws; a long message is capped", () => {
    expect(() => selectJiraOpsAlert({ status: "open" })).toThrow();
    expect(() => selectJiraOpsAlert("nope")).toThrow();
    expect(
      fieldMap(selectJiraOpsAlert({ ...ALERT, message: "m".repeat(5000) }))["Message"],
    ).toContain("more characters not shown");
  });
});
