/** The fixed texts a refused run reports. */

/**
 * What a run with a `run` step reports when there is no engine agent. A prompt step runs through
 * that agent, which exists only when a remote vendor is both enabled and has its key in the Vault
 * (`platform/assemble/llm-vendors.ts`); the local model that answers `nimbus ask` is not an agent.
 * So the text names both conditions (a vendor enabled with no key gets this too) and the local
 * model, instead of reading as "no model set".
 */
export const WORKFLOW_NEEDS_MODEL_MESSAGE =
  "A workflow prompt step needs a remote model, and none is ready: a vendor must be enabled under " +
  "[llm.remote.<vendor>] in nimbus.toml and have its <vendor>.api_key in the Vault. " +
  "A local model answers nimbus ask but does not run workflow steps. " +
  "Query, write and report steps need no model.";

export const WORKFLOW_CHANGED_MESSAGE =
  "ERR_WORKFLOW_CHANGED: the workflow was edited after this run was blocked; run it again instead";
