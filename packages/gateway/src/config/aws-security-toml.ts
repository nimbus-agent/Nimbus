/**
 * `[aws_security]`: which of AWS's security services Nimbus reads, with the AWS credentials it holds.
 *
 * ```toml
 * [aws_security]
 * guardduty = true                       # default false: nothing is read
 * security_hub = true                    # default false
 * regions = ["eu-west-1", "us-east-1"]   # at most 10; empty: the Region of the stored credentials
 * ```
 *
 * The section is refused whole when any of it is wrong: a Region dropped without a word would leave
 * its findings out of the report. A role pack cannot set it.
 */
import type { EffectiveSection } from "./layered-merge.ts";
import {
  loadStrictConfig,
  type StrictConfig,
  StrictSectionError,
  strictSections,
  strictStrings,
  strictTable,
} from "./strict-section.ts";

const SECTION = "aws_security";
export const MAX_AWS_SECURITY_REGIONS = 10;
const REGION = /^[a-z]{2,4}(?:-[a-z]+)+-\d{1,2}$/;

/** An AWS Region's name. It becomes an argument of the `aws` program, so nothing else may pass. */
export function isAwsRegion(value: string): boolean {
  return value.length <= 40 && REGION.test(value);
}

export interface AwsSecurityConfig {
  readonly guardduty: boolean;
  readonly security_hub: boolean;
  readonly regions: readonly string[];
}

const NOTHING: AwsSecurityConfig = Object.freeze({
  guardduty: false,
  security_hub: false,
  regions: [],
});

/** The config from the layered sections; throws `StrictSectionError`. */
export function readAwsSecurityConfig(sections: readonly EffectiveSection[]): AwsSecurityConfig {
  const all = strictSections(sections, SECTION);
  const [main] = all;
  if (main === undefined) return NOTHING;
  if (all.length > 1 || main.header !== SECTION || main.isArray) {
    throw new StrictSectionError(`only one [${SECTION}] table is known`);
  }
  const table = strictTable(main, `[${SECTION}]`, ["guardduty", "security_hub", "regions"]);
  const isOn = (key: "guardduty" | "security_hub"): boolean => {
    const value = table[key] ?? false;
    if (typeof value === "boolean") return value;
    throw new StrictSectionError(`[${SECTION}].${key} must be true or false`);
  };
  const regions = strictStrings(table["regions"], `[${SECTION}].regions`, {
    max: MAX_AWS_SECURITY_REGIONS,
    ok: isAwsRegion,
    expected: "an AWS Region such as eu-west-1",
  });
  return Object.freeze({
    guardduty: isOn("guardduty"),
    security_hub: isOn("security_hub"),
    regions,
  });
}

/** Read per use, so a changed list of Regions takes effect on the next run. */
export function loadAwsSecurityConfig(configDir: string): StrictConfig<AwsSecurityConfig> {
  return loadStrictConfig(configDir, SECTION, readAwsSecurityConfig);
}
