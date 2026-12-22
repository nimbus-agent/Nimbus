import { expect } from "bun:test";
import { parseExtensionManifestForRegistry } from "@nimbus-dev/registry-format";
import { buildOperationModel, type OperationModel } from "../model.ts";

export const SERVICE_ID = "ext_petstore";
const OPTS = { serviceId: SERVICE_ID, maxOperations: 200 } as const;

export type Doc = Record<string, unknown>;

/** A one-operation document; `op` and `extra` are merged in. */
export function doc(op: Doc = {}, extra: Doc = {}): Doc {
  return {
    openapi: "3.1.0",
    servers: [{ url: "https://api.example.com" }],
    paths: { "/things": { get: { operationId: "listThings", ...op } } },
    ...extra,
  };
}

export function build(
  d: Doc,
  opts: { serviceId: string; maxOperations: number } = OPTS,
): OperationModel {
  return buildOperationModel(d, opts);
}

export function errorOf(fn: () => unknown): Error {
  try {
    fn();
  } catch (e) {
    return e as Error;
  }
  throw new Error("expected a throw");
}

/** The manifest Task 3 will write, parsed with the registry's own parser. */
export function manifestParses(model: OperationModel): void {
  const manifest = {
    id: "petstore",
    version: "0.1.0",
    permissions: { network: model.hosts },
    ...(Object.keys(model.credentials).length > 0 ? { credentials: model.credentials } : {}),
  };
  const parsed = parseExtensionManifestForRegistry(JSON.stringify(manifest)).manifest;
  expect(parsed.permissions.network).toEqual([...model.hosts]);
  expect(parsed.credentials ?? {}).toEqual({ ...model.credentials });
}
