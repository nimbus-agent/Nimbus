/**
 * `[access_review]` (Phase 12 Wave 4, invariant I72):
 *
 * ```toml
 * [access_review]
 * aws = true            # default false: nothing is read
 * unused_days = 30      # 30 to 365
 * ignore = ["arn:aws:iam::123456789012:role/break-glass*"]
 * okta = true           # default false (invariant I74)
 * okta_ignore = ["break-glass@acme.example", "Payroll"]   # a person or an application, by name or id
 *
 * [[access_review.terraform]]     # optional: without it there are findings and no drafts
 * account = "123456789012"
 * repo = "acme/infra"             # github.com
 * base = "main"
 * files = ["envs/prod/iam.tf"]    # 1 to 20 paths
 * ```
 *
 * The section is refused whole when any of it is wrong: an `ignore` line dropped without a word
 * would report a break-glass role as unused. A role pack cannot set it.
 */
import { isSafeCommitPathGateway } from "../connectors/connector-writes/commit-limits.ts";
import { isRepositoryName } from "../supplychain/repository-name.ts";
import type { EffectiveSection } from "./layered-merge.ts";
import {
  loadStrictConfig,
  type StrictConfig,
  StrictSectionError,
  strictSections,
  strictStrings,
  strictTable,
} from "./strict-section.ts";

const SECTION = "access_review";
const TERRAFORM = "access_review.terraform";
const MAX_IGNORE = 200;
const MAX_TERRAFORM = 20;
const MAX_FILES = 20;
const DAYS = { min: 30, max: 365 };
/** An ARN of IAM, `*` allowed anywhere after the first part. A path may hold any character from `!` to `~`. */
const IGNORE = /^arn:[\w*-]{1,20}:iam::[\d*]{1,12}:[!-~]{1,600}$/;
const MAX_STARS = 5;
const BRANCH = /^(?!.*(?:\.\.|\/\/|\.lock$|[./]$))[A-Za-z0-9][\w./-]{0,199}$/;

export interface TerraformMapping {
  readonly account: string;
  readonly repo: string;
  readonly base: string;
  readonly files: readonly string[];
}

export interface AccessReviewConfig {
  readonly aws: boolean;
  readonly unusedDays: number;
  readonly ignore: readonly string[];
  readonly okta: boolean;
  readonly oktaIgnore: readonly string[];
  readonly terraform: readonly TerraformMapping[];
}

const NOTHING: AccessReviewConfig = Object.freeze({
  aws: false,
  unusedDays: DAYS.min,
  ignore: [],
  okta: false,
  oktaIgnore: [],
  terraform: [],
});

function matching(value: unknown, what: string, ok: (v: string) => boolean, is: string): string {
  if (typeof value !== "string" || !ok(value))
    throw new StrictSectionError(`${what} must be ${is}`);
  return value;
}

function terraformMapping(section: EffectiveSection): TerraformMapping {
  const what = `[[${TERRAFORM}]]`;
  const table = strictTable(section, what, ["account", "repo", "base", "files"]);
  const files = strictStrings(table["files"], `files in ${what}`, {
    max: MAX_FILES,
    ok: (v) => v.endsWith(".tf") && isSafeCommitPathGateway(v),
    expected: "the path of a .tf file in the repository",
  });
  if (files.length === 0) throw new StrictSectionError(`files in ${what} must name 1 to 20 files`);
  return Object.freeze({
    account: matching(
      table["account"],
      `account in ${what}`,
      (v) => /^\d{12}$/.test(v),
      "a 12-digit AWS account id in quotes",
    ),
    repo: matching(
      table["repo"],
      `repo in ${what}`,
      isRepositoryName,
      "an owner/name on github.com",
    ),
    base: matching(table["base"], `base in ${what}`, (v) => BRANCH.test(v), "a branch name"),
    files,
  });
}

function onOff(table: Readonly<Record<string, unknown>>, key: string): boolean {
  const on = table[key] ?? false;
  if (typeof on !== "boolean") {
    throw new StrictSectionError(`[${SECTION}].${key} must be true or false`);
  }
  return on;
}

function unusedDays(value: unknown): number {
  const days = value ?? DAYS.min;
  if (typeof days !== "number" || !Number.isInteger(days) || days < DAYS.min || days > DAYS.max) {
    throw new StrictSectionError(`[${SECTION}].unused_days must be a whole number, 30 to 365`);
  }
  return days;
}

/** The config from the layered sections; throws `StrictSectionError`. */
export function readAccessReviewConfig(sections: readonly EffectiveSection[]): AccessReviewConfig {
  const all = strictSections(sections, SECTION);
  if (all.length === 0) return NOTHING;
  const main = all.filter((s) => s.header === SECTION && !s.isArray);
  const blocks = all.filter((s) => s.header === TERRAFORM && s.isArray);
  if (main.length > 1 || main.length + blocks.length !== all.length) {
    throw new StrictSectionError(`only one [${SECTION}] table and [[${TERRAFORM}]] are known`);
  }
  if (blocks.length > MAX_TERRAFORM) {
    throw new StrictSectionError(`[[${TERRAFORM}]]: at most ${String(MAX_TERRAFORM)} entries`);
  }
  const table =
    main[0] === undefined
      ? {}
      : strictTable(main[0], `[${SECTION}]`, [
          "aws",
          "unused_days",
          "ignore",
          "okta",
          "okta_ignore",
        ]);
  const aws = onOff(table, "aws");
  const okta = onOff(table, "okta");
  const terraform = blocks.map(terraformMapping);
  const accounts = terraform.map((t) => t.account);
  const twice = accounts.find((a, i) => accounts.indexOf(a) !== i);
  if (twice !== undefined) {
    throw new StrictSectionError(`[[${TERRAFORM}]]: account ${twice} is listed twice`);
  }
  return Object.freeze({
    aws,
    unusedDays: unusedDays(table["unused_days"]),
    ignore: strictStrings(table["ignore"], `[${SECTION}].ignore`, {
      max: MAX_IGNORE,
      ok: (v) => IGNORE.test(v) && v.split("*").length - 1 <= MAX_STARS,
      expected: "an IAM ARN, with at most 5 * where anything may stand",
    }),
    okta,
    oktaIgnore: strictStrings(table["okta_ignore"], `[${SECTION}].okta_ignore`, {
      max: MAX_IGNORE,
      ok: (v) => v.trim() === v && v !== "" && v.length <= 512 && !/[*?]/.test(v),
      expected: "the name or id of an application or a person, written out: no * or ?",
    }),
    terraform,
  });
}

/** Read per use, so an edit takes effect on the next run. */
export function loadAccessReviewConfig(configDir: string): StrictConfig<AccessReviewConfig> {
  return loadStrictConfig(configDir, SECTION, readAccessReviewConfig);
}
