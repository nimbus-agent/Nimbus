import type { Logger } from "pino";

export type FetchInput = string | URL | Request;

interface CapturedLog {
  obj: unknown;
  msg: string | undefined;
}

export function capturingLogger(base: Logger): { logger: Logger; warns: CapturedLog[] } {
  const warns: CapturedLog[] = [];
  const logger = {
    ...base,
    warn: (o: unknown, msg?: string) => {
      warns.push({ obj: o, msg });
    },
  } as unknown as Logger;
  return { logger, warns };
}
