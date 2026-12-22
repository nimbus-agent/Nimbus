import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildOperationModel, type OperationDef } from "../model.ts";

export type Args = Record<string, unknown>;
export type Env = Record<string, string | undefined>;
export interface RequestModule {
  buildRequest(op: OperationDef, args: Args, env: Env): { url: string; init: RequestInit };
  callOperation(
    op: OperationDef,
    args: Args,
    deps: { fetch: typeof fetch; env: Env },
  ): Promise<string>;
  RequestError: new (message: string) => Error;
  MAX_RESPONSE_CHARS: number;
  MAX_BODY_BYTES: number;
  MAX_READ_BYTES: number;
  assertWithinBase(op: OperationDef, url: URL): void;
  checkedUrl(op: OperationDef, href: string): URL;
  TRUNCATED_MARKER: string;
  REQUEST_TIMEOUT_MS: number;
}

const doc = JSON.parse(
  readFileSync(join(import.meta.dir, "../__fixtures__", "petstore.json"), "utf8"),
) as Record<string, unknown>;
export const model = buildOperationModel(doc, { serviceId: "ext_petstore", maxOperations: 200 });

/** The nearest `node_modules/<pkg>` at or above `from` (the linker decides where). */
export function installedPackageDir(pkg: string, from: string): string {
  let at = from;
  for (;;) {
    const candidate = join(at, "node_modules", ...pkg.split("/"));
    if (existsSync(candidate)) return candidate;
    const parent = dirname(at);
    if (parent === at) throw new Error(`${pkg} is not installed at or above ${from}`);
    at = parent;
  }
}

export function op(tool: string): OperationDef {
  const found = model.operations.find((o) => o.tool === tool);
  if (found === undefined) throw new Error(`no ${tool}`);
  return found;
}

export const ENV: Env = {
  API_KEY: "k-123",
  BEARER_AUTH: "t-456",
  BASIC_USER: "user",
  BASIC_PASSWORD: "p:w",
};

export function headersOf(init: RequestInit): Headers {
  return new Headers(init.headers);
}

/** A fetch that records each call and answers with `res`. */
export function recordingFetch(res: () => Response): {
  fetch: typeof fetch;
  calls: [string, RequestInit][];
} {
  const calls: [string, RequestInit][] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push([String(input), init ?? {}]);
    return res();
  }) as typeof fetch;
  return { fetch: f, calls };
}
