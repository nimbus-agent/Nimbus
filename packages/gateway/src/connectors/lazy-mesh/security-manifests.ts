import type { ExtensionManifest } from "../../extensions/manifest.ts";

// The sandbox policies of the security connectors that call a vendor API, spread into
// `FIRST_PARTY_MANIFESTS`. None writes to the filesystem. GitGuardian lists both SaaS regions; a
// self-hosted `gitguardian.api_url` adds its own host at spawn time (`phase3-security-quality.ts`).

function manifest(id: string, network: string[]): ExtensionManifest {
  return {
    id,
    version: "1.0.0",
    permissions: { network, filesystem: { read: [], write: [] } },
    updateChannel: "stable",
  };
}

export const SECURITY_FIRST_PARTY_MANIFESTS: Record<string, ExtensionManifest> = {
  semgrep: manifest("com.nimbus.semgrep", ["semgrep.dev"]),
  wiz: manifest("com.nimbus.wiz", ["api.app.wiz.io", "auth.app.wiz.io"]),
  gitguardian: manifest("com.nimbus.gitguardian", [
    "api.gitguardian.com",
    "api.eu1.gitguardian.com",
  ]),
};
