import { scrubbedPino } from "../../platform/gateway-log-file.ts";

export const executorLog = scrubbedPino({
  name: "executor",
  level: process.env["NIMBUS_LOG_LEVEL"] ?? "info",
});
