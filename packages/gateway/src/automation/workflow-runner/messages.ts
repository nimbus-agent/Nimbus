/** The fixed texts a refused run reports. */

/** What a run with a `run` step and no enabled model vendor reports. */
export const WORKFLOW_NEEDS_MODEL_MESSAGE =
  "Workflows need a model: enable a vendor under [llm.remote.<vendor>] in nimbus.toml " +
  "and store its <vendor>.api_key in the Vault.";

export const WORKFLOW_CHANGED_MESSAGE =
  "ERR_WORKFLOW_CHANGED: the workflow was edited after this run was blocked; run it again instead";
