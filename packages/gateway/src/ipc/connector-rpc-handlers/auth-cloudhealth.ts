// `connector.auth cloudhealth` (Phase 8 S5a-4): a CloudHealth API key, probed against `/olap_reports` before it is
// stored (one egress row first, I29).

import { singleApiKeyAuth } from "./auth-single-key.ts";

export const connectorAuthCloudhealth = singleApiKeyAuth("cloudhealth", "CloudHealth");
