/** One repository on a faked GitHub, behind the real dispatcher and the real executors of an access draft. */
import type { TerraformMapping } from "../../config/access-review-toml.ts";
import { createStubVault } from "../../connectors/connector-sync-test-helpers.ts";
import { mcpClientToolKey } from "../../connectors/lazy-mesh/tool-map.ts";
import { createConnectorDispatcher } from "../../connectors/registry.ts";
import { makeEgressSink } from "../../egress/egress-ledger.ts";
import {
  type AccessDraftHandle,
  buildAccessDraftHandle,
} from "../../engine/access-draft-executor.ts";
import { type ExecutorPolicyDep, NO_POLICY_OVERLAY } from "../../engine/executor.ts";
import type { AnswerSource } from "../../engine/types.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { type ConsentCoordinator, humanOnlyConsent } from "../../ipc/consent.ts";
import { type AccessDraftOutcome, draftAccess } from "../draft.ts";
import type { DraftRequest } from "../draft-plan.ts";
import { readAccessState } from "../read.ts";
import { ACCOUNT, type Harness } from "./access-sync.test-helpers.ts";

export const HEAD = "a".repeat(40);
export const MAPPING: TerraformMapping = {
  account: ACCOUNT,
  repo: "acme/infra",
  base: "main",
  files: ["iam.tf"],
};
const BRANCH = "nimbus/least-privilege-p-0badcafe";

type Input = Record<string, unknown>;

export interface Prompt {
  readonly actionType: string | undefined;
  readonly prompt: string;
}

export interface FakeGithub {
  /** The files at `base`; undefined is a file that is not there, null one GitHub withholds. */
  files: Record<string, string | null | undefined>;
  readonly calls: { readonly tool: string; readonly input: Input }[];
  readonly prompts: Prompt[];
  /** Answers instead of the fake's own. */
  replies: Record<string, (input: Input) => unknown>;
  /** The owner's answer to a prompt; yes by default. */
  answer: (prompt: Prompt) => boolean;
  answerSource: AnswerSource;
  readonly handle: AccessDraftHandle;
  draft(request?: Partial<DraftRequest>): Promise<AccessDraftOutcome>;
}

const reply = (body: unknown): unknown => ({
  content: [{ type: "text", text: JSON.stringify(body) }],
});
export const failure = (text: string): unknown => ({
  isError: true,
  content: [{ type: "text", text }],
});

export function fakeGithub(
  h: Harness,
  file: string,
  policyHitl: ExecutorPolicyDep = NO_POLICY_OVERLAY,
): FakeGithub {
  h.config = { ...h.config, terraform: [MAPPING] };
  const own: Record<string, (input: Input) => unknown> = {
    github_files_get: (input) =>
      reply({
        ref: input["ref"],
        headSha: HEAD,
        files: (input["paths"] as string[]).map((path) => {
          const content = g.files[path];
          if (content === undefined) return { path, exists: false };
          const about = { path, exists: true, mode: "100644", sha: "b".repeat(40), size: 1 };
          return content === null ? { ...about, withheld: "binary" } : { ...about, content };
        }),
      }),
    github_branch_create: () => reply({ ok: true, ref: `refs/heads/${BRANCH}`, sha: HEAD }),
    github_commit_prepare: (input) =>
      reply({
        headSha: HEAD,
        files: (input["files"] as { path: string }[]).map(({ path }) => ({
          path,
          exists: true,
          mode: "100644",
          oldSha: "b".repeat(40),
          oldContent: g.files[path],
        })),
      }),
    github_file_commit: () => reply({ ok: true, commitSha: "c".repeat(40) }),
    github_pr_create: () => reply({ number: 7 }),
  };
  const tools = Object.fromEntries(
    Object.entries(own).map(([tool, answer]) => [
      mcpClientToolKey("github", tool),
      {
        execute: async (raw: unknown) => {
          const input = raw as Input;
          g.calls.push({ tool, input });
          return (g.replies[tool] ?? answer)(input);
        },
      },
    ]),
  );
  const answered = (actionType: string | undefined, prompt: string): boolean => {
    const asked = { actionType, prompt };
    g.prompts.push(asked);
    return g.answer(asked);
  };
  const owner: ConsentCoordinator = {
    requestConsent: async (_client, { actionType, prompt }) => ({
      approved: answered(actionType, prompt),
      answerSource: g.answerSource,
    }),
    requestConfirmedConsent: async (_client, { actionType, prompt, confirmText }) => ({
      approved: answered(actionType, prompt),
      typed: confirmText,
      answerSource: g.answerSource,
    }),
    rejectAllPending: () => {},
    pendingCount: () => 0,
  };
  const g: FakeGithub = {
    files: { "iam.tf": file },
    calls: [],
    prompts: [],
    replies: {},
    answer: () => true,
    answerSource: "human",
    handle: buildAccessDraftHandle({
      localIndex: new LocalIndex(h.db),
      dispatcher: createConnectorDispatcher(
        { listTools: async () => tools },
        { accessReadFiles: () => h.config.terraform },
      ),
      egressSink: makeEgressSink(h.db),
      policyHitl,
      vault: createStubVault({}),
      humanConsent: (onNonHuman) => humanOnlyConsent(owner, onNonHuman),
    }),
    draft: (request = {}) =>
      draftAccess(
        {
          handle: g.handle,
          state: readAccessState(h.db),
          config: h.config,
          clientId: "cli-1",
          now: h.now,
          hex: "0badcafe",
        },
        { policy: "p", only: [], ...request },
      ),
  };
  return g;
}
