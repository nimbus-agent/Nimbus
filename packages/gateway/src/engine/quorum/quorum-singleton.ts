import { QuorumCoordinator } from "./quorum-coordinator.ts";

/** Process-wide quorum aggregator; its send is bound once the IPC server exists. */
export const quorumCoordinator = new QuorumCoordinator();
