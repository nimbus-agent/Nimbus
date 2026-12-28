import type { ExtensionManifest } from "../../extensions/manifest.ts";
import { baseManifest } from "./manifest-builder.ts";

// The sandbox policies of the payments, support, hiring, sales and reference connectors, spread
// into `FIRST_PARTY_MANIFESTS`.

export const BUSINESS_FIRST_PARTY_MANIFESTS: Record<string, ExtensionManifest> = {
  stripe: baseManifest("com.nimbus.stripe", {
    network: ["api.stripe.com"],
    filesystem: { read: [], write: [] },
  }),

  mercury: baseManifest("com.nimbus.mercury", {
    network: ["api.mercury.com"],
    filesystem: { read: [], write: [] },
  }),

  raindrop: baseManifest("com.nimbus.raindrop", {
    network: ["api.raindrop.io"],
    filesystem: { read: [], write: [] },
  }),

  intercom: baseManifest("com.nimbus.intercom", {
    network: ["api.intercom.io"],
    filesystem: { read: [], write: [] },
  }),

  zendesk: baseManifest("com.nimbus.zendesk", {
    network: [],
    filesystem: { read: [], write: [] },
  }),

  lever: baseManifest("com.nimbus.lever", {
    network: ["api.lever.co"],
    filesystem: { read: [], write: [] },
  }),

  greenhouse: baseManifest("com.nimbus.greenhouse", {
    network: ["harvest.greenhouse.io"],
    filesystem: { read: [], write: [] },
  }),

  pipedrive: baseManifest("com.nimbus.pipedrive", {
    network: ["api.pipedrive.com"],
    filesystem: { read: [], write: [] },
  }),

  stackoverflow: baseManifest("com.nimbus.stackoverflow", {
    network: ["api.stackoverflowteams.com"],
    filesystem: { read: [], write: [] },
  }),

  zotero: baseManifest("com.nimbus.zotero", {
    network: ["api.zotero.org"],
    filesystem: { read: [], write: [] },
  }),

  ramp: baseManifest("com.nimbus.ramp", {
    network: ["api.ramp.com"],
    filesystem: { read: [], write: [] },
  }),

  mendeley: baseManifest("com.nimbus.mendeley", {
    network: ["api.mendeley.com"],
    filesystem: { read: [], write: [] },
  }),
};
