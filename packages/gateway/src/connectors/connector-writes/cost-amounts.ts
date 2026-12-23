// packages/gateway/src/connectors/connector-writes/cost-amounts.ts
// What a budget update does to the monthly amounts of a stored budget, shared by the Datadog,
// CloudHealth and Flexera writes (connectors 0.36.0). All three lay the amounts they are given over
// the stored ones, matched by month and by what splits the budget, and none can remove one. Each
// vendor turns its own shapes into a `BudgetAmount`; this module says what changes, and what the
// undo sends back. Imports nothing from the row table.
import { beforeReplyJson, boolAt, excerptHead, stringAt } from "./before-select.ts";
import {
  type CostReversibilityEntry,
  keep,
  NONE,
  restored,
  restoreFields,
} from "./cost-captures.ts";
import type { BeforeStateField } from "./types.ts";

/** One month's amount, for one part of a budget that is split. */
export interface BudgetAmount {
  /** What makes it the same one, stored or given. */
  readonly key: string;
  /** What the owner reads: the month, and the part of the budget. */
  readonly label: string;
  /** Undefined when the reply holds none that can be read. */
  readonly amount: number | undefined;
}

export interface StoredAmounts {
  readonly amounts: readonly BudgetAmount[];
  /** What the reply says it leaves out, or undefined when it holds every stored amount. */
  readonly missing: string | undefined;
}

export function ownValue(v: unknown, key: string): unknown {
  return typeof v === "object" && v !== null && Object.hasOwn(v, key)
    ? Reflect.get(v, key)
    : undefined;
}

export function numberAt(v: unknown, key: string): number | undefined {
  const n = ownValue(v, key);
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

/**
 * How many entries the reply says it leaves out, under `key`, as text: undefined only for a plain 0,
 * so a reply that does not say is never taken as whole.
 */
export function leftOut(reply: unknown, key: string, what: string): string | undefined {
  const n = numberAt(reply, key);
  if (n === 0) return undefined;
  return n === undefined ? `an unknown number of ${what}` : `${String(n)} ${what}`;
}

/** The stored amounts by key. One stored twice has no amount: which of the two counts is unknown. */
function byKey(amounts: readonly BudgetAmount[]): ReadonlyMap<string, BudgetAmount> {
  const out = new Map<string, BudgetAmount>();
  for (const a of amounts) out.set(a.key, out.has(a.key) ? { ...a, amount: undefined } : a);
  return out;
}

/** The amounts a call gives, or undefined when it gives none or one that cannot be read. */
function givenAmounts(
  given: unknown,
  read: (entry: unknown) => BudgetAmount | undefined,
): readonly BudgetAmount[] | undefined {
  if (!Array.isArray(given)) return undefined;
  const out: BudgetAmount[] = [];
  for (const entry of given) {
    const amount = read(entry);
    if (amount === undefined) return undefined;
    out.push(amount);
  }
  return out;
}

function wasText(was: BudgetAmount | undefined, whole: boolean): string {
  if (was !== undefined) return was.amount === undefined ? "(unknown)" : String(was.amount);
  return whole ? "(new)" : "(unknown: not all stored amounts were read)";
}

/**
 * Each amount the call sets, `old -> new`, and how many stored ones it leaves as they are. An amount
 * the reply does not hold is called new only when the reply is known to hold them all.
 */
export function amountFields(
  stored: StoredAmounts,
  given: unknown,
  read: (entry: unknown) => BudgetAmount | undefined,
): readonly BeforeStateField[] {
  const known = byKey(stored.amounts);
  const more = stored.missing === undefined ? "" : ` (and ${stored.missing})`;
  const changes = givenAmounts(given, read);
  if (changes === undefined) {
    const label =
      given === undefined ? "Amounts stored" : "Amounts stored (the new ones could not be read)";
    return [{ label, value: `${String(known.size)}${more}` }];
  }
  const touched = new Set(changes.map((c) => c.key).filter((key) => known.has(key)));
  return [
    {
      label: "Amounts to set",
      value: excerptHead(
        changes
          .map(
            (c) =>
              `${c.label}: ${wasText(known.get(c.key), stored.missing === undefined)} -> ${String(c.amount)}`,
          )
          .join(", "),
      ),
    },
    { label: "Other amounts, unchanged", value: `${String(known.size - touched.size)}${more}` },
  ];
}

export interface BudgetUpdateUndo {
  readonly toolId: string;
  /** The input key of the amounts the update takes. */
  readonly listKey: string;
  /** The on/off settings the update takes. */
  readonly flags: readonly string[];
  /** Whether the update's schema takes this name, already trimmed. */
  readonly nameOk: (name: string) => boolean;
  /** The smallest amount the update's schema takes. */
  readonly minAmount: number;
  readonly stored: (reply: unknown) => StoredAmounts;
  readonly read: (entry: unknown) => BudgetAmount | undefined;
}

/** Every one of the three takes whole amounts up to this. */
const MAX_AMOUNT = 1e12;

/**
 * An update's undo: the same tool with the old name and settings, and the old amount of each entry
 * the call set. There is none when one of them cannot be set back: an added amount (nothing removes
 * one), an old amount the tool would not take, or more than a capture holds. The capture is the old
 * amounts alone, in the order of the call's own entries, which say the rest.
 */
export function budgetUpdateUndo(spec: BudgetUpdateUndo): CostReversibilityEntry {
  const fields = ["name", ...spec.flags];
  const keys = [...fields, spec.listKey];
  const settable = (n: number | undefined): n is number =>
    n !== undefined && Number.isInteger(n) && n >= spec.minAmount && n <= MAX_AMOUNT;

  const oldAmounts = (reply: unknown, given: unknown): readonly number[] | undefined => {
    const known = byKey(spec.stored(reply).amounts);
    const old = givenAmounts(given, spec.read)?.map((g) => known.get(g.key)?.amount);
    return old?.every(settable) === true ? old : undefined;
  };

  return {
    captures: {
      keys,
      pick(reply, picked) {
        const j = beforeReplyJson(reply);
        const name = stringAt(j, ["name"])?.trim();
        const old = oldAmounts(j, picked[spec.listKey]);
        return {
          name: name !== undefined && spec.nameOk(name) ? keep(name) : NONE,
          ...Object.fromEntries(spec.flags.map((flag) => [flag, keep(boolAt(j, [flag]))])),
          [spec.listKey]: old === undefined ? NONE : keep(old),
        };
      },
    },
    decl: {
      class: "reversible",
      inverse: spec.toolId,
      fromBefore: keys,
      invert(input, captured) {
        const budgetId = input["budgetId"];
        if (typeof budgetId !== "string") return undefined;
        // The connector trims a name before it sends it.
        const back = restoreFields(input, captured, fields, (key, v) =>
          key === "name" && typeof v === "string" ? v.trim() : v,
        );
        if (back === null) return undefined;
        const given = input[spec.listKey];
        if (given !== undefined) {
          const old = restored(captured, spec.listKey);
          if (!Array.isArray(given) || !Array.isArray(old) || old.length !== given.length) {
            return undefined;
          }
          const changed = given.flatMap((entry: unknown, i) =>
            typeof entry !== "object" || entry === null || numberAt(entry, "amount") === old[i]
              ? []
              : [{ ...entry, amount: old[i] as unknown }],
          );
          if (changed.length > 0) back[spec.listKey] = changed;
        }
        return Object.keys(back).length === 0 ? undefined : { budgetId, ...back };
      },
    },
  };
}
