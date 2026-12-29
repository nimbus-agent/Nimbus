/** Whether a call that takes no parameters got none: nothing, `null` or `{}`. */
export function isEmptyParams(params: unknown): boolean {
  if (params === undefined || params === null) return true;
  return typeof params === "object" && !Array.isArray(params) && Object.keys(params).length === 0;
}
