// What the AWS security services share when they ask one Region.

import { isAwsRegion } from "../../config/aws-security-toml.ts";

export type RunAws = (
  args: string[],
) => Promise<{ readonly ok: boolean; readonly text: string; readonly stderr?: string }>;

/** `UnrecognizedClient…` is also what AWS answers in a Region that is not enabled for the account. */
export const AWS_NOT_ALLOWED =
  /An error occurred \((?:AccessDenied\w*|UnauthorizedOperation|UnrecognizedClient\w*)\)/;

/** The Region in the local AWS settings, or null. Asks nobody. */
export async function awsProfileRegion(run: RunAws): Promise<string | null> {
  const { ok, text } = await run(["configure", "get", "region"]);
  const region = text.trim();
  return ok && isAwsRegion(region) ? region : null;
}
