/**
 * Whether a package's licence fits the owner's rule (`[supply_chain] license_deny` or
 * `license_allow`). Reads SPDX expressions; what cannot be read is `unknown`, never `pass`.
 */
import type { LicenseRule } from "../config/supply-chain-toml.ts";
import { SPDX_EXCEPTION_IDS, SPDX_LICENSE_IDS } from "./spdx-ids.ts";

export type LicenseResult = "violates" | "unknown" | "pass";

const MAX_EXPRESSION = 1000;
const WORD = /^[A-Za-z0-9.:+-]+$/;

/** One licence of an expression, lower-case. `GPL-2.0+` is `gpl-2.0`, or later. */
interface Leaf {
  readonly id: string;
  readonly orLater: boolean;
  readonly exception: string | undefined;
  /** The id, and the exception if there is one, are of the SPDX list. */
  readonly listed: boolean;
}

const OR_LATER = /(?:\+|-or-later)$/;

function leafOf(text: string): Leaf {
  const [id = "", exception] = text.toLowerCase().split(" with ");
  const listed =
    SPDX_LICENSE_IDS.has(id.replace(/\+$/, "")) &&
    (exception === undefined || SPDX_EXCEPTION_IDS.has(exception));
  return { id: id.replace(OR_LATER, ""), orLater: OR_LATER.test(id), exception, listed };
}

/** Whether a rule entry names this licence. A trailing `*` is a prefix of the licence id alone. */
function names(entry: string, leaf: Leaf): boolean {
  const rule = leafOf(entry);
  if (rule.exception !== leaf.exception) return false;
  if (rule.id.endsWith("*")) {
    // `AGPL-3.0-*` names `AGPL-3.0-or-later`, however that is written.
    const spellings = leaf.orLater ? [leaf.id, `${leaf.id}-or-later`, `${leaf.id}+`] : [leaf.id];
    return spellings.some((id) => id.startsWith(rule.id.slice(0, -1)));
  }
  // "2.0 or later" is named by a rule for 2.0, and a rule for "2.0 or later" names 2.0.
  return rule.id === leaf.id;
}

function judgeLeaf(leaf: Leaf, rule: LicenseRule): LicenseResult {
  const named = (l: Leaf): boolean => rule.ids.some((entry) => names(entry, l));
  if (rule.kind === "deny") {
    if (named(leaf) || named({ ...leaf, exception: undefined })) return "violates";
  } else if (named(leaf)) {
    return "pass";
  }
  if (!leaf.listed) return "unknown";
  return rule.kind === "deny" ? "pass" : "violates";
}

const WORST: readonly LicenseResult[] = ["violates", "unknown", "pass"];
const worst = (results: readonly LicenseResult[]): LicenseResult =>
  WORST.find((r) => results.includes(r)) ?? "unknown";
const best = (results: readonly LicenseResult[]): LicenseResult =>
  WORST.findLast((r) => results.includes(r)) ?? "unknown";

class Unreadable extends Error {}

/** `AND` binds tighter than `OR`, as SPDX says. Throws `Unreadable`. */
class Reader {
  readonly #words: string[];
  #at = 0;

  constructor(
    text: string,
    private readonly rule: LicenseRule,
  ) {
    this.#words = text.match(/[()]|[^\s()]+/g) ?? [];
  }

  read(): LicenseResult {
    const result = this.#either();
    if (this.#at !== this.#words.length) throw new Unreadable();
    return result;
  }

  #take(word: string): boolean {
    if (this.#words[this.#at]?.toUpperCase() !== word) return false;
    this.#at += 1;
    return true;
  }

  #name(): string {
    const word = this.#words[this.#at];
    if (word === undefined || !WORD.test(word) || /^(?:and|or|with)$/i.test(word)) {
      throw new Unreadable();
    }
    this.#at += 1;
    return word;
  }

  #either(): LicenseResult {
    const parts = [this.#all()];
    while (this.#take("OR")) parts.push(this.#all());
    return best(parts);
  }

  #all(): LicenseResult {
    const parts = [this.#one()];
    while (this.#take("AND")) parts.push(this.#one());
    return worst(parts);
  }

  #one(): LicenseResult {
    if (this.#take("(")) {
      const inner = this.#either();
      if (!this.#take(")")) throw new Unreadable();
      return inner;
    }
    const id = this.#name();
    const text = this.#take("WITH") ? `${id} WITH ${this.#name()}` : id;
    return judgeLeaf(leafOf(text), this.rule);
  }
}

function judgeExpression(text: string, rule: LicenseRule): LicenseResult {
  if (text.length > MAX_EXPRESSION) return "unknown";
  try {
    return new Reader(text, rule).read();
  } catch (e) {
    if (e instanceof Unreadable) return "unknown";
    throw e;
  }
}

/** The licences a package states: `NOASSERTION`, `NONE` and nothing at all say nothing. */
export function statedLicenses(...values: readonly (string | null)[]): string[] {
  const said = values
    .map((v) => v?.trim() ?? "")
    .filter((v) => !/^(?:noassertion|none|)$/i.test(v));
  return [...new Set(said)];
}

/** The worse result when a package's two licence fields disagree. */
export function judgeLicenses(stated: readonly string[], rule: LicenseRule): LicenseResult {
  return worst(stated.map((text) => judgeExpression(text, rule)));
}
