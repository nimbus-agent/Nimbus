import { expect, test } from "bun:test";
import { readMuteRules } from "./cloudwatch-mutes.ts";

const ARN = "arn:aws:cloudwatch:us-east-1:123456789012:alarm-mute-rule:";
const rules = (...names: string[]) =>
  JSON.stringify({
    AlarmMuteRuleSummaries: names.map((n) => ({ AlarmMuteRuleArn: ARN + n, Status: "ACTIVE" })),
  });
const rule = (...AlarmNames: unknown[]) => JSON.stringify({ MuteTargets: { AlarmNames } });

async function read(list: string | null, one: (name: string) => string | null = () => rule()) {
  const asked: string[] = [];
  const got = await readMuteRules(async (args) => {
    const json = args.at(-1) ?? "";
    if (args[1] === "list-alarm-mute-rules") {
      expect(args).toEqual(["cloudwatch", "list-alarm-mute-rules", "--statuses", "ACTIVE"]);
      return { ok: list !== null, text: list ?? "" };
    }
    expect(args.slice(0, 3)).toEqual(["cloudwatch", "get-alarm-mute-rule", "--cli-input-json"]);
    const name = (JSON.parse(json) as { AlarmMuteRuleName: string }).AlarmMuteRuleName;
    asked.push(name);
    const text = one(name);
    return { ok: text !== null, text: text ?? "" };
  });
  return { names: [...got.names].sort(), complete: got.complete, asked };
}

test("no rule mutes nothing, and that is certain", async () => {
  for (const none of ["", "{}", rules()]) {
    expect(await read(none)).toEqual({ names: [], complete: true, asked: [] });
  }
});

test("the alarms of all active rules", async () => {
  const got = await read(rules("night", "a:b"), (n) =>
    n === "night" ? rule("a", "b") : rule("c"),
  );
  expect(got).toEqual({ names: ["a", "b", "c"], complete: true, asked: ["night", "a:b"] });
});

test("at most 20 rules are asked for, and then it is not certain", async () => {
  const names = Array.from({ length: 21 }, (_, i) => `r${String(i)}`);
  const got = await read(rules(...names), (n) => rule(`alarm-${n}`));
  expect(got.asked).toEqual(names.slice(0, 20));
  expect(got.names).toHaveLength(20);
  expect(got.complete).toBe(false);
});

test("a list that cannot be read: an old command line, a missing right, another shape", async () => {
  for (const bad of [null, "<html>", "[]", '{"AlarmMuteRuleSummaries":{}}']) {
    expect(await read(bad)).toEqual({ names: [], complete: false, asked: [] });
  }
  const odd = JSON.stringify({ AlarmMuteRuleSummaries: [5, {}, { AlarmMuteRuleArn: "x" }] });
  expect(await read(odd)).toEqual({ names: [], complete: false, asked: [] });
});

test("one rule that cannot be read leaves what the others say", async () => {
  for (const bad of [null, "<html>", "{}", rule(5), '{"MuteTargets":{"AlarmNames":"a"}}']) {
    const got = await read(rules("bad", "good"), (n) => (n === "bad" ? bad : rule("a")));
    expect([got.names, got.complete]).toEqual([["a"], false]);
  }
});
