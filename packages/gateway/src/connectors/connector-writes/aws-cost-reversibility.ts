// packages/gateway/src/connectors/connector-writes/aws-cost-reversibility.ts
// The reversibility of the AWS cost writes (connectors 0.28.0, owner rulings 2026-12-21), used by the
// ONE table in `reversibility.ts`. A change is undone by the same tool with the values its before
// reader captured. Each captured value is JSON (so a name that reads `none` is never the sentinel) or
// `none` when it cannot be restored through the tool or is too long to keep; an inverse that needs
// a `none` value is not built. The three creates have no entry (unknown, like `gcal_event_create`):
// a create has no before reader, and the anomaly creates' inverses need the ARN the create returns.
import { currentTagStatuses, itemWithArn, tagChanges } from "./aws-cost-readers.ts";
import { arrayAt, beforeReplyJson, stringAt } from "./before-select.ts";
import type { BeforeCaptures, ReversibilityDecl } from "./types.ts";

type ReversibilityEntry = { readonly decl: ReversibilityDecl; readonly captures?: BeforeCaptures };

/** A value that cannot be restored through the tool, or does not fit a capture. */
const NONE = "none";
/** A captured value may be at most this long (the runner's `CAPTURE_VALUE_MAX`). */
const CAPTURE_MAX = 512;

/** `v` as a capture: its JSON, or `none` when absent or too long. */
function keep(v: unknown): string {
  if (v === undefined) return NONE;
  const json = JSON.stringify(v);
  return json.length <= CAPTURE_MAX ? json : NONE;
}

/** A captured value back as JSON, or `undefined` for `none`, an absent key or bad JSON. */
function restored(captured: Readonly<Record<string, string>>, key: string): unknown {
  const v = captured[key];
  if (v === undefined || v === NONE) return undefined;
  try {
    return JSON.parse(v) as unknown;
  } catch {
    return undefined;
  }
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * The captured values of the fields `keys` the call set and changed: `{}` when it changed none of
 * them, `null` when one it set cannot be restored.
 */
function restoreFields(
  input: Readonly<Record<string, unknown>>,
  captured: Readonly<Record<string, string>>,
  keys: readonly string[],
): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (input[key] === undefined) continue;
    const was = restored(captured, key);
    if (was === undefined) return null;
    if (!same(was, input[key])) out[key] = was;
  }
  return out;
}

/** `{ [idKey]: id, ...back }` when there is something to restore, else `undefined`. */
function inverseOf(
  idKey: string,
  id: unknown,
  back: Record<string, unknown> | null,
): Record<string, unknown> | undefined {
  if (typeof id !== "string" || back === null || Object.keys(back).length === 0) return undefined;
  return { [idKey]: id, ...back };
}

// ---- Budgets -------------------------------------------------------------------------------------

/** The periods `aws_budget_update` accepts (a CUSTOM budget's period cannot be set back). */
const BUDGET_TIME_UNITS: ReadonlySet<string> = new Set([
  "DAILY",
  "MONTHLY",
  "QUARTERLY",
  "ANNUALLY",
]);

const BUDGET_CAPTURES: BeforeCaptures = {
  keys: ["amount", "timeUnit"],
  pick(reply) {
    const j = beforeReplyJson(reply);
    const limit = (j as { limit?: unknown } | null)?.limit;
    const period = stringAt(j, ["period"]);
    return {
      amount: typeof limit === "number" && limit > 0 ? keep(limit) : NONE,
      timeUnit: period !== undefined && BUDGET_TIME_UNITS.has(period) ? keep(period) : NONE,
    };
  },
};

// ---- Anomaly monitors and subscriptions ----------------------------------------------------------

const MONITOR_CAPTURES: BeforeCaptures = {
  keys: ["name"],
  pick(reply, picked) {
    return { name: keep(stringAt(itemWithArn(reply, picked["monitorArn"], "monitor"), ["name"])) };
  },
};

/** One `{Dimensions: {Key, MatchOptions: [GREATER_THAN_OR_EQUAL], Values: [n]}}` leaf, else `undefined`. */
function impactLeaf(e: unknown): { key: string; value: number } | undefined {
  const key = stringAt(e, ["Dimensions", "Key"]);
  const match = arrayAt(e, ["Dimensions", "MatchOptions"]);
  const values = arrayAt(e, ["Dimensions", "Values"]);
  if (key === undefined || match?.length !== 1 || match[0] !== "GREATER_THAN_OR_EQUAL")
    return undefined;
  if (values?.length !== 1 || typeof values[0] !== "string") return undefined;
  const value = Number(values[0]);
  return Number.isFinite(value) && value >= 0 ? { key, value } : undefined;
}

const THRESHOLD_KEYS: Readonly<Record<string, "thresholdAbsolute" | "thresholdPercent">> = {
  ANOMALY_TOTAL_IMPACT_ABSOLUTE: "thresholdAbsolute",
  ANOMALY_TOTAL_IMPACT_PERCENTAGE: "thresholdPercent",
};

/**
 * A threshold expression as the tool's `thresholdAbsolute` / `thresholdPercent`: one leaf, or an
 * `And` of one of each (what the tool writes). Anything else (an `Or`, another key) is `undefined`.
 */
export function thresholdInputs(
  expr: unknown,
): { thresholdAbsolute?: number; thresholdPercent?: number } | undefined {
  if (expr === null || expr === undefined) return undefined;
  const leaves = arrayAt(expr, ["And"]) ?? [expr];
  if (leaves.length === 0 || leaves.length > 2) return undefined;
  const out: { thresholdAbsolute?: number; thresholdPercent?: number } = {};
  for (const e of leaves) {
    const leaf = impactLeaf(e);
    const field = leaf === undefined ? undefined : THRESHOLD_KEYS[leaf.key];
    if (leaf === undefined || field === undefined || out[field] !== undefined) return undefined;
    out[field] = leaf.value;
  }
  return out;
}

/** The subscribers as the tool's `emails` or `snsTopicArn`; a mix, or none, is not restorable. */
function subscriberInputs(subs: readonly unknown[] | undefined): {
  emails: unknown;
  snsTopicArn: unknown;
} {
  const all = subs ?? [];
  const emails = all
    .filter((s) => stringAt(s, ["type"]) === "EMAIL")
    .map((s) => stringAt(s, ["address"]));
  const sns = all
    .filter((s) => stringAt(s, ["type"]) === "SNS")
    .map((s) => stringAt(s, ["address"]));
  const readable = [...emails, ...sns].every((a) => a !== undefined);
  if (!readable || all.length !== emails.length + sns.length)
    return { emails: undefined, snsTopicArn: undefined };
  if (sns.length === 0 && emails.length > 0) return { emails, snsTopicArn: undefined };
  if (emails.length === 0 && sns.length === 1) return { emails: undefined, snsTopicArn: sns[0] };
  return { emails: undefined, snsTopicArn: undefined };
}

const SUBSCRIPTION_FIELDS = [
  "name",
  "frequency",
  "monitorArns",
  "emails",
  "snsTopicArn",
  "thresholdAbsolute",
  "thresholdPercent",
] as const;

const SUBSCRIPTION_CAPTURES: BeforeCaptures = {
  keys: SUBSCRIPTION_FIELDS,
  pick(reply, picked) {
    const s = itemWithArn(reply, picked["subscriptionArn"], "subscription");
    const subscribers = subscriberInputs(arrayAt(s, ["subscribers"]));
    const threshold = thresholdInputs((s as { thresholdExpression?: unknown }).thresholdExpression);
    return {
      name: keep(stringAt(s, ["name"])),
      frequency: keep(stringAt(s, ["frequency"])),
      monitorArns: keep(arrayAt(s, ["monitorArns"])),
      emails: keep(subscribers.emails),
      snsTopicArn: keep(subscribers.snsTopicArn),
      thresholdAbsolute: threshold === undefined ? NONE : keep(threshold.thresholdAbsolute ?? null),
      thresholdPercent: threshold === undefined ? NONE : keep(threshold.thresholdPercent ?? null),
    };
  },
};

/**
 * The subscribers to restore, whole (the old emails, or the old topic): `{}` when the call set none
 * or changed none, `null` when the ones it set cannot be restored.
 */
function restoreSubscribers(
  input: Readonly<Record<string, unknown>>,
  captured: Readonly<Record<string, string>>,
): Record<string, unknown> | null {
  if (input["emails"] === undefined && input["snsTopicArn"] === undefined) return {};
  const emails = restored(captured, "emails");
  const sns = restored(captured, "snsTopicArn");
  if (emails === undefined && sns === undefined) return null;
  if (same(emails, input["emails"]) && same(sns, input["snsTopicArn"])) return {};
  return emails === undefined ? { snsTopicArn: sns } : { emails };
}

/**
 * The threshold to restore, whole (both parts, as they were): `{}` when the call set none or changed
 * none, `null` when the one it set cannot be restored.
 */
function restoreThreshold(
  input: Readonly<Record<string, unknown>>,
  captured: Readonly<Record<string, string>>,
): Record<string, unknown> | null {
  const { thresholdAbsolute, thresholdPercent } = input;
  if (thresholdAbsolute === undefined && thresholdPercent === undefined) return {};
  const abs = restored(captured, "thresholdAbsolute");
  const pct = restored(captured, "thresholdPercent");
  if (abs === undefined || pct === undefined) return null;
  if (same(abs, thresholdAbsolute ?? null) && same(pct, thresholdPercent ?? null)) return {};
  return {
    ...(typeof abs === "number" ? { thresholdAbsolute: abs } : {}),
    ...(typeof pct === "number" ? { thresholdPercent: pct } : {}),
  };
}

/**
 * A subscription change's inverse. Subscribers and a threshold are each restored whole, whichever
 * part of them the call set.
 */
function invertSubscription(
  input: Readonly<Record<string, unknown>>,
  captured: Readonly<Record<string, string>>,
): Record<string, unknown> | undefined {
  const fields = restoreFields(input, captured, ["name", "frequency", "monitorArns"]);
  const subscribers = restoreSubscribers(input, captured);
  const threshold = restoreThreshold(input, captured);
  if (fields === null || subscribers === null || threshold === null) return undefined;
  return inverseOf("subscriptionArn", input["subscriptionArn"], {
    ...fields,
    ...subscribers,
    ...threshold,
  });
}

// ---- Cost-allocation tags ------------------------------------------------------------------------

const TAG_CAPTURES: BeforeCaptures = {
  keys: ["statuses"],
  pick(reply, picked) {
    const now = currentTagStatuses(reply, picked["tags"]);
    return { statuses: keep(Object.fromEntries(now)) };
  },
};

function invertTags(
  input: Readonly<Record<string, unknown>>,
  captured: Readonly<Record<string, string>>,
): Record<string, unknown> | undefined {
  const was = restored(captured, "statuses");
  if (was === null || typeof was !== "object") return undefined;
  const before = was as Record<string, unknown>;
  const tags: { key: string; status: string }[] = [];
  for (const { key, status } of tagChanges(input["tags"])) {
    const old = Object.hasOwn(before, key) ? before[key] : undefined;
    if (old !== "Active" && old !== "Inactive") return undefined;
    if (old !== status) tags.push({ key, status: old });
  }
  return tags.length === 0 ? undefined : { tags };
}

export const AWS_COST_REVERSIBILITY: Readonly<Record<string, ReversibilityEntry>> = Object.freeze({
  aws_budget_update: {
    captures: BUDGET_CAPTURES,
    decl: {
      class: "reversible",
      inverse: "aws_budget_update",
      fromBefore: ["amount", "timeUnit"],
      invert: (input, captured) =>
        inverseOf("name", input["name"], restoreFields(input, captured, ["amount", "timeUnit"])),
    },
  },
  aws_budget_delete: {
    decl: {
      class: "irreversible",
      reason: "a deleted budget takes its alerts, their subscribers and its spend history with it",
    },
  },
  aws_cost_anomaly_monitor_update: {
    captures: MONITOR_CAPTURES,
    decl: {
      class: "reversible",
      inverse: "aws_cost_anomaly_monitor_update",
      fromBefore: ["name"],
      invert: (input, captured) =>
        inverseOf("monitorArn", input["monitorArn"], restoreFields(input, captured, ["name"])),
    },
  },
  aws_cost_anomaly_monitor_delete: {
    decl: {
      class: "irreversible",
      reason:
        "a monitor made again has a new ARN and starts learning the account's spend from scratch",
    },
  },
  aws_cost_anomaly_subscription_update: {
    captures: SUBSCRIPTION_CAPTURES,
    decl: {
      class: "reversible",
      inverse: "aws_cost_anomaly_subscription_update",
      fromBefore: SUBSCRIPTION_FIELDS,
      invert: invertSubscription,
    },
  },
  aws_cost_anomaly_subscription_delete: {
    decl: {
      class: "irreversible",
      reason:
        "a subscription made again has a new ARN, so nothing that named the old one follows it",
    },
  },
  aws_cost_allocation_tag_update: {
    captures: TAG_CAPTURES,
    decl: {
      class: "reversible",
      inverse: "aws_cost_allocation_tag_update",
      fromBefore: ["statuses"],
      invert: invertTags,
    },
  },
});
