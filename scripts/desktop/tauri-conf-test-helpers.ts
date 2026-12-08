/** JSON shapes shared by the desktop staging tests that read the Tauri config files. */

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

export function isObject(v: Json | undefined): v is { [k: string]: Json } {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
