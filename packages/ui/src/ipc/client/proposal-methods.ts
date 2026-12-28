/** The owner's approval of an outside agent's proposal, through the shell. */

import { invoke } from "@tauri-apps/api/core";
import type { ApproveOutcome } from "../approve-proposal";
import type { NimbusIpcClient } from "./client-types";
import { parseError } from "./replies";

const REFUSALS: Readonly<Record<string, string>> = {
  ERR_APPROVE_BUSY: "Another approval is open. Finish that one first.",
  ERR_APPROVE_RUNNING:
    "The action you approved before is not finished yet. Answer its confirmation if one is open, or wait until it is done.",
  ERR_APPROVE_NOT_WAITING: "This proposal is no longer waiting. Nothing was run.",
  ERR_APPROVE_TOO_LONG:
    "This action is too long to read in the app's dialogs. Approve it in a terminal, or decline it. With approve_in set to desktop it can only be declined.",
  ERR_APPROVE_CONNECTION_CHANGED:
    "Nimbus reconnected while you were reading. Nothing was sent. Open the proposal again.",
  ERR_APPROVE_BAD_REPLY: "The app could not read this proposal, so it cannot show it for approval.",
};

export const proposalMethods: Pick<NimbusIpcClient, "approveProposal"> = {
  async approveProposal(id: string): Promise<ApproveOutcome> {
    try {
      return await invoke<ApproveOutcome>("approve_proposal", { id });
    } catch (e) {
      const err = parseError(e);
      const [code = "", seconds] = err.message.split(":");
      if (code === "ERR_APPROVE_WAIT") {
        throw new Error(`You just cancelled an approval. Try again in ${seconds} seconds.`);
      }
      throw new Error(REFUSALS[code] ?? err.message);
    }
  },
};
