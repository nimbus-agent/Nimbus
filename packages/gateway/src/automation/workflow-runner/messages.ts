/** The fixed texts a refused run reports. */

/**
 * What a run with a `run` step and no enabled model vendor reports. A prompt step runs through the
 * engine agent, which exists only with a remote vendor (`gateway-main.ts`); the local model that
 * answers `nimbus ask` is not an agent, so the text says so instead of reading as "no model set".
 */
export const WORKFLOW_NEEDS_MODEL_MESSAGE =
  "A workflow prompt step needs a remote model, and none is enabled: enable a vendor under " +
  "[llm.remote.<vendor>] in nimbus.toml and store its <vendor>.api_key in the Vault. " +
  "A local model answers nimbus ask but does not run workflow steps. " +
  "Query, write and report steps need no model.";

export const WORKFLOW_CHANGED_MESSAGE =
  "ERR_WORKFLOW_CHANGED: the workflow was edited after this run was blocked; run it again instead";
