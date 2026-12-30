// Which alarms CloudWatch's mute rules hold back now. Written from AWS's service description. An older `aws`
// does not know the commands, and a key may lack the right: then it is not certain that the others are heard.

import { isRecord } from "../../util/json-object.ts";
import { parseAwsReply } from "../_lib/aws-cli.ts";

const MAX_RULES = 20;
const ARN_PART = ":alarm-mute-rule:";

export type MuteRules = {
  /** The alarms the rules name. */
  readonly names: ReadonlySet<string>;
  /** Every active rule was read, so an alarm that is not named is not muted by one. */
  readonly complete: boolean;
};

type Run = (args: string[]) => Promise<{ readonly ok: boolean; readonly text: string }>;

/** The rules' names, null for one that has none; null when the answer is something else. */
function ruleNames(text: string): (string | null)[] | null {
  const answer = parseAwsReply(text);
  if (!isRecord(answer)) return null;
  const { AlarmMuteRuleSummaries: list = [] } = answer;
  if (!Array.isArray(list)) return null;
  return (list as unknown[]).map((raw) => {
    const arn = isRecord(raw) ? raw["AlarmMuteRuleArn"] : undefined;
    const at = typeof arn === "string" ? arn.indexOf(ARN_PART) : -1;
    return typeof arn === "string" && at >= 0 ? arn.slice(at + ARN_PART.length) : null;
  });
}

function alarmsOfRule(text: string): string[] | null {
  const answer = parseAwsReply(text);
  const targets = isRecord(answer) ? answer["MuteTargets"] : undefined;
  const names = isRecord(targets) ? targets["AlarmNames"] : undefined;
  return Array.isArray(names) && names.every((n) => typeof n === "string") ? names : null;
}

/** Never throws for an answer it cannot read. */
export async function readMuteRules(run: Run): Promise<MuteRules> {
  const names = new Set<string>();
  const list = await run(["cloudwatch", "list-alarm-mute-rules", "--statuses", "ACTIVE"]);
  const rules = list.ok ? ruleNames(list.text) : null;
  if (rules === null) return { names, complete: false };
  let complete = rules.length <= MAX_RULES;
  for (const rule of rules.slice(0, MAX_RULES)) {
    // Inside JSON: as an argument, a name that begins with `-` or `file://` would mean something else.
    const input = JSON.stringify({ AlarmMuteRuleName: rule });
    const one =
      rule === null
        ? null
        : await run(["cloudwatch", "get-alarm-mute-rule", "--cli-input-json", input]);
    const alarms = one?.ok === true ? alarmsOfRule(one.text) : null;
    if (alarms === null) complete = false;
    for (const alarm of alarms ?? []) names.add(alarm);
  }
  return { names, complete };
}
