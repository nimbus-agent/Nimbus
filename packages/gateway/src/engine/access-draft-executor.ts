/**
 * The two executors of `nimbus access draft` (I72 (f), static D58). Built once by `gateway-main.ts` and
 * bound into the platform's slot, only on a gateway that is not demo-rooted (I41).
 *
 * - The reader asks nobody: every approval request is denied, so an org policy that wants one for the
 *   read makes it fail. Its action type reaches one tool and the listed files (`engine/access-read.ts`).
 * - The writer asks the owner on the connection that ran the command. The coordinator it is given takes a
 *   person's answer only, so `--yes`, a script and an old client are declined.
 *
 * Neither has a delegation (I20) or standing rules (I55).
 */
import { loadAccessReviewConfig } from "../config/access-review-toml.ts";
import {
  commitHeadFrom,
  GITHUB_COMMIT_BOUND,
} from "../connectors/connector-writes/commit-bound.ts";
import { githubHostFromVault } from "../connectors/github-host.ts";
import { mcpClientToolKey } from "../connectors/lazy-mesh/tool-map.ts";
import { forwardBoundWriteCapabilities } from "../connectors/registry.ts";
import type { ConsentCoordinator } from "../ipc/consent.ts";
import { constantTimeStringEqual } from "../util/timing-safe-compare.ts";
import type { NimbusVault } from "../vault/index.ts";
import type { AccessReadFiles } from "./access-read.ts";
import { bindConsentChannel, type ToolExecutor } from "./executor.ts";
import { type ExecutorBuildParams, NEVER_ASKED_CONSENT, newExecutorOnChannel } from "./run-ask.ts";
import type { ConnectorDispatcher } from "./types.ts";

type Runs = Pick<ToolExecutor, "execute">;

export interface AccessDraftHandle {
  readonly reader: Runs;
  /** A new one for each call, on the asking connection. */
  readonly makeWriter: (o: {
    readonly clientId: string;
    /** The commit the files were read at; the new branch must still be there when the commit is prepared. */
    readonly commit: string;
    /** Told when it is not. Nobody is asked and nothing is committed. */
    readonly onMoved: () => void;
    /** Told when an approval was refused because it did not come from a person. */
    readonly onNonHuman: () => void;
  }) => Runs;
  /** False for GitHub Enterprise Server, and when the Vault cannot tell. */
  readonly githubIsDotcom: () => Promise<boolean>;
}

export type AccessDraftHandleParams = Omit<
  ExecutorBuildParams,
  "clientId" | "consentCoordinator"
> & {
  readonly vault: NimbusVault;
  /** The owner's coordinator, taking a person's answer only. */
  readonly humanConsent: (onNonHuman: () => void) => ConsentCoordinator;
};

/** For the dispatcher: the files the config lists now. A section that does not read lists none. */
export function accessReadOptions(configDir: string): {
  readonly accessReadFiles: () => readonly AccessReadFiles[];
} {
  return {
    accessReadFiles: () => {
      const loaded = loadAccessReviewConfig(configDir);
      return loaded.kind === "error" ? [] : loaded.config.terraform;
    },
  };
}

/** The read a commit is prepared with. */
const COMMIT_READ = mcpClientToolKey("github", GITHUB_COMMIT_BOUND.prepare.tool);

/**
 * The gateway binds a commit to the head its prepare read finds. The new text was made from `commit`, so a
 * head that is another one fails that read, which refuses the write before anyone is asked.
 */
function onlyFrom(
  dispatcher: ConnectorDispatcher,
  commit: string,
  onMoved: () => void,
): ConnectorDispatcher {
  return forwardBoundWriteCapabilities(dispatcher, {
    dispatch: async (action) => {
      const reply = await dispatcher.dispatch(action);
      if (action.payload?.["mcpToolId"] !== COMMIT_READ) return reply;
      const head = commitHeadFrom(reply);
      if (head !== undefined && !constantTimeStringEqual(head, commit)) {
        onMoved();
        throw new Error("the branch is not at the commit that was read");
      }
      return reply;
    },
  });
}

export function buildAccessDraftHandle(p: AccessDraftHandleParams): AccessDraftHandle {
  return {
    reader: newExecutorOnChannel(p, NEVER_ASKED_CONSENT, undefined, {}, p.localIndex),
    makeWriter: ({ clientId, commit, onMoved, onNonHuman }) =>
      newExecutorOnChannel(
        { ...p, dispatcher: onlyFrom(p.dispatcher, commit, onMoved) },
        bindConsentChannel(p.humanConsent(onNonHuman), clientId),
        undefined,
        {},
        p.localIndex,
      ),
    githubIsDotcom: async () => (await githubHostFromVault(p.vault)) === "dotcom",
  };
}
