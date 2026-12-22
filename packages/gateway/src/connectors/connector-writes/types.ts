// packages/gateway/src/connectors/connector-writes/types.ts
// The vocabulary of the write table: the row types, and the builders that declare a row. Both live
// in `types/`; everything outside that folder imports them from here.

export {
  BEFORE_STATE_MAX_FIELDS,
  beforeGuardReasonProblem,
  beforeReadArgKeyProblems,
  beforeReaderArgKeys,
  pickBeforeReaderArgs,
  withBefore,
} from "./types/before-declaration.ts";
export { boundWriteProblems, SETTLE_VALUE_KEYS, withBound } from "./types/bound-declaration.ts";
export { withConfirm, withRefusal } from "./types/confirm-declaration.ts";
export {
  fieldlessWrite,
  previewTemplateKeys,
  row,
  TEMPLATE_PLACEHOLDER,
  textField,
  withPreview,
} from "./types/preview-declaration.ts";
export type {
  BeforeCaptures,
  BeforeGuardContext,
  BeforeStateField,
  BeforeStateGuard,
  BeforeStateRead,
  BeforeStateReader,
  BeforeStateUnavailableReason,
  BoundField,
  BoundWrite,
  ConfirmTemplate,
  ConnectorWrite,
  ConnectorWriteBeforeState,
  ConnectorWritePreviewTemplate,
  ConnectorWriteRow,
  ConnectorWriteTransport,
  ConnectorWriteWave,
  PrepareDiff,
  PrepareRead,
  PrepareSettle,
  PreviewCredentialInfo,
  PreviewCredentialResolver,
  PreviewFieldKind,
  PreviewFieldTemplate,
  ReversibilityClass,
  ReversibilityDecl,
  TribalKbConfig,
} from "./types/row-types.ts";
