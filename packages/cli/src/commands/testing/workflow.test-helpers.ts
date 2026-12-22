// The mocks have to be in place before the command module below is loaded.
import "../../../test/helpers/cli-mocks.ts";

const mod = await import("../workflow.ts");
export const {
  runWorkflowCli,
  runWorkflowList,
  runWorkflowDelete,
  runWorkflowSave,
  runWorkflowRun,
  runWorkflowUnschedule,
  runWorkflowResume,
  runWorkflowExport,
  runWorkflowImport,
  WORKFLOW_IMPORT_YES_REFUSAL,
} = mod;
