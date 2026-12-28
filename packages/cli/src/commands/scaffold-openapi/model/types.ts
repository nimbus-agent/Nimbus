/** The operation model: what the generator writes an extension from. */

export interface ParamDef {
  readonly name: string;
  readonly in: "path" | "query" | "header";
  readonly arg: string;
  readonly required: boolean;
}
export interface CredentialUse {
  readonly kind: "header" | "query" | "bearer" | "basic";
  readonly name?: string;
  readonly env: string;
  readonly passwordEnv?: string;
}
export interface OperationDef {
  readonly tool: string;
  readonly method: string;
  readonly path: string;
  readonly server: string;
  readonly params: readonly ParamDef[];
  readonly body: "json" | "unsupported" | null;
  /** Whether the document marks the request body required (false when there is none). */
  readonly bodyRequired: boolean;
  readonly inputSchema: Record<string, unknown>;
  readonly description: string;
  readonly credential: CredentialUse | null;
}
export interface OperationModel {
  readonly hosts: readonly string[];
  readonly operations: readonly OperationDef[];
  readonly credentials: Readonly<Record<string, { readonly env: string }>>;
  readonly skipped: readonly { readonly operation: string; readonly reason: string }[];
  readonly unsupportedSchemes: readonly string[];
  readonly warnings: readonly string[];
  readonly cutNames: readonly { readonly from: string; readonly to: string }[];
}
