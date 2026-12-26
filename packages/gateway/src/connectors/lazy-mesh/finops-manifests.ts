import type { ExtensionManifest } from "../../extensions/manifest.ts";
import type { FlexeraRegion } from "../_lib/flexera-token.ts";
import { networkOnlyManifest as manifest } from "./manifest-builder.ts";

// The FinOps connectors' sandbox policies (Phase 10), spread into `FIRST_PARTY_MANIFESTS`. None of them
// writes to the filesystem. Vantage and CloudZero each have one fixed vendor host; OpenCost and Kubecost run in the owner's
// own cluster, so their network list is empty here and the one host the owner stored is added at
// spawn time as an owner-configured entry (`phase3-finops.ts`, as for Argo CD). CloudHealth has a REST
// host and a GraphQL host. Flexera One has a login host and two API hosts in each region.

/** The hosts the Flexera connector calls, by the region the owner stored: only that region's. */
export const FLEXERA_HOSTS: Readonly<Record<FlexeraRegion, readonly string[]>> = {
  us: ["login.flexera.com", "api.optima.flexeraeng.com", "api.flexera.com"],
  eu: ["login.flexera.eu", "api.optima-eu.flexeraeng.com", "api.flexera.eu"],
  au: ["login.flexera.au", "api.optima-apac.flexeraeng.com", "api.flexera.au"],
};

export const FINOPS_FIRST_PARTY_MANIFESTS: Record<string, ExtensionManifest> = {
  vantage: manifest("com.nimbus.vantage", ["api.vantage.sh"]),
  opencost: manifest("com.nimbus.opencost", []),
  kubecost: manifest("com.nimbus.kubecost", []),
  cloudzero: manifest("com.nimbus.cloudzero", ["api.cloudzero.com"]),
  cloudhealth: manifest("com.nimbus.cloudhealth", [
    "chapi.cloudhealthtech.com",
    "apps.cloudhealthtech.com",
  ]),
  // The default region. A spawn for another one names that region's hosts instead.
  flexera: manifest("com.nimbus.flexera", [...FLEXERA_HOSTS.us]),
};
