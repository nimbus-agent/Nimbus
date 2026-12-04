/**
 * TYPES ONLY — no runtime export, no executable statement (guardian header; the coverage floor
 * lists this file as zero-executable). Every CLI gateway connection is a `ProvingIpcClient`
 * (`lib/ipc-proof/proving-ipc-client.ts`); the raw transport classes are not re-exported as
 * values, so nothing can construct a client that skips the gateway proof through this module.
 */
export type { IPCClient, IPCClientOptions, MockClient, NimbusClient } from "@nimbus-dev/client";
