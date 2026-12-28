import type { ExtensionManifest } from "../../extensions/manifest.ts";
import { networkOnlyManifest as manifest } from "./manifest-builder.ts";

// The sandbox policies of the security connectors that call a vendor API, spread into
// `FIRST_PARTY_MANIFESTS`. None writes to the filesystem. GitGuardian lists both SaaS regions; a
// self-hosted `gitguardian.api_url` adds its own host at spawn time (`phase3-security-quality.ts`).

export const SECURITY_FIRST_PARTY_MANIFESTS: Record<string, ExtensionManifest> = {
  semgrep: manifest("com.nimbus.semgrep", ["semgrep.dev"]),
  wiz: manifest("com.nimbus.wiz", ["api.app.wiz.io", "auth.app.wiz.io"]),
  gitguardian: manifest("com.nimbus.gitguardian", [
    "api.gitguardian.com",
    "api.eu1.gitguardian.com",
  ]),
  // The one host is the owner's own org, added at spawn time from `okta.org_url`.
  okta: manifest("com.nimbus.okta", []),
  firehydrant: manifest("com.nimbus.firehydrant", ["api.firehydrant.io"]),
};
