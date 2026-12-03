/**
 * The facade every CLI command imports. CLI unit tests mock THIS module process-wide
 * (`test/helpers/cli-mocks.ts`); the implementation and its tests live in
 * `proving-ipc-client-impl.ts`.
 *
 * These are fresh bindings, not `export { … } from`: Bun's `mock.module` writes the mock through a
 * re-export into the module it re-exports, which would replace the implementation for its own
 * tests too.
 */
import * as impl from "./proving-ipc-client-impl.ts";

export const ProvingIpcClient = impl.ProvingIpcClient;
export type ProvingIpcClient = impl.ProvingIpcClient;
export const GatewayProofError = impl.GatewayProofError;
export type GatewayProofError = impl.GatewayProofError;
export const defaultProofKeyPath = impl.defaultProofKeyPath;
export const PROOF_TIMEOUT_MS = impl.PROOF_TIMEOUT_MS;
export type GatewayProofErrorKind = impl.GatewayProofErrorKind;
export type ProvingIpcClientOptions = impl.ProvingIpcClientOptions;
