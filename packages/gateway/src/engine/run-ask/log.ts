import { scrubbedPino } from "../../platform/gateway-log-file.ts";

export const runAskLog = scrubbedPino({
  name: "run-ask",
  level: process.env["NIMBUS_LOG_LEVEL"] ?? "info",
});
