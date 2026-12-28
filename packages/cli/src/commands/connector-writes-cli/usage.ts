/** The usage lines of `nimbus connector writes`. */

import type { ConnectorWritesDeps } from "./deps.ts";

export const ENABLE_USAGE =
  "Usage: nimbus connector writes enable <service> [--wave 2|3|4]\n" +
  "       nimbus connector writes enable <service> --door agent [--wave 2|3|4] [--approve <tool-id|prefix*> ...]\n" +
  "       nimbus connector writes enable mcp_<id> --door agent|model [--approve <tool> ...]\n" +
  "       nimbus connector writes enable iac --wave 4 [--workdir <dir> ...] [--cloud aws,azure,gcp] [--region <r> ...] [--net <host> ...]\n" +
  "       nimbus connector writes enable kubernetes --wave 4 --grant <namespace>@<context> [--grant ...]";
export const DISABLE_USAGE = "Usage: nimbus connector writes disable <service> [--door agent]";
export const STATUS_USAGE = "Usage: nimbus connector writes status [--json]";
export const WRITES_USAGE = `${ENABLE_USAGE}\n${DISABLE_USAGE}\n${STATUS_USAGE}`;

export function usage(d: ConnectorWritesDeps, text: string): void {
  d.error(text);
  process.exitCode = 2;
}
