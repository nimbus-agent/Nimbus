import type { SkipReasonKey } from "../media-cmd.ts";

/** Every `SkipReason` at zero, spread into a test summary and overridden per-test. */
export const zeroReasons: Record<SkipReasonKey, number> = {
  over_byte_cap: 0,
  no_local_model: 0,
  no_remote_grant: 0,
  unresolvable_modality: 0,
  fetch_miss: 0,
  path_outside_roots: 0,
  transcode_failed: 0,
  transcribe_failed: 0,
  describe_failed: 0,
  unsupported_image_format: 0,
  not_configured: 0,
  rate_limited: 0,
};
