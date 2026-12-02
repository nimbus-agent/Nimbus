// `connector.auth climatiq` (Phase 8 S5a-2): a Climatiq API key, probed with a free factor search (never a billed
// estimate) before it is stored (one egress row first, I29).

import { singleApiKeyAuth } from "./auth-single-key.ts";

export const connectorAuthClimatiq = singleApiKeyAuth("climatiq", "Climatiq");
