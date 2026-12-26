/** Per-call facts the caller (gateway code, never the model) knows about an action. */
export interface ExecuteOptions {
  /** The door found the row's `before` reader unlisted: `unavailable (failed)`, no read runs. */
  readonly beforeReaderUnlisted?: boolean;
  /** A bound row's prepare tool was unlisted: refused (`prepare: tool unavailable`); no read. */
  readonly prepareToolUnlisted?: boolean;
}
