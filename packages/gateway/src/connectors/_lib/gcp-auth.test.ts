import { describe, expect, test } from "bun:test";

import { createMockVault } from "../../vault/mock.ts";
import {
  gcloudAuthEnv,
  gcloudKeyFileEnv,
  loadGcpAuthFromVault,
  resolveGcpAuth,
} from "./gcp-auth.ts";

describe("gcloudKeyFileEnv", () => {
  test("sets the variable the gcloud CLI reads, not only the ADC one it ignores", () => {
    expect(gcloudKeyFileEnv("/keys/sa.json")).toEqual({
      GOOGLE_APPLICATION_CREDENTIALS: "/keys/sa.json",
      CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: "/keys/sa.json",
    });
  });

  test("carries nothing else — no credential material beyond the path", () => {
    expect(Object.keys(gcloudKeyFileEnv("/k.json")).sort()).toEqual([
      "CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE",
      "GOOGLE_APPLICATION_CREDENTIALS",
    ]);
  });
});

describe("resolveGcpAuth", () => {
  test("a key path wins over auth_source — the explicit service account is more specific", () => {
    expect(resolveGcpAuth("/k.json", "gcloud")).toEqual({ kind: "key", credPath: "/k.json" });
  });
  test("auth_source = gcloud with no key → the user's gcloud login", () => {
    expect(resolveGcpAuth(null, "gcloud")).toEqual({ kind: "gcloud" });
    expect(resolveGcpAuth("  ", " gcloud ")).toEqual({ kind: "gcloud" });
  });
  test("neither → null (not configured)", () => {
    expect(resolveGcpAuth(null, null)).toBeNull();
    expect(resolveGcpAuth("", "something-else")).toBeNull();
  });
});

describe("gcloudAuthEnv", () => {
  test("key mode sets both credential variables plus CLOUDSDK_CONFIG passthrough", () => {
    expect(
      gcloudAuthEnv({ kind: "key", credPath: "/k.json" }, { CLOUDSDK_CONFIG: "/cfg/gcloud" }),
    ).toEqual({
      CLOUDSDK_CONFIG: "/cfg/gcloud",
      GOOGLE_APPLICATION_CREDENTIALS: "/k.json",
      CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: "/k.json",
    });
  });
  test("gcloud mode sets NO credential override — gcloud uses its own active login", () => {
    expect(gcloudAuthEnv({ kind: "gcloud" }, { CLOUDSDK_CONFIG: "/cfg/gcloud" })).toEqual({
      CLOUDSDK_CONFIG: "/cfg/gcloud",
    });
    expect(gcloudAuthEnv({ kind: "gcloud" }, {})).toEqual({});
  });
});

describe("loadGcpAuthFromVault", () => {
  test("reads gcp.credentials_json_path and gcp.auth_source", async () => {
    const v = createMockVault();
    expect(await loadGcpAuthFromVault(v)).toBeNull();
    await v.set("gcp.auth_source", "gcloud");
    expect(await loadGcpAuthFromVault(v)).toEqual({ kind: "gcloud" });
    await v.set("gcp.credentials_json_path", "/k.json");
    expect(await loadGcpAuthFromVault(v)).toEqual({ kind: "key", credPath: "/k.json" });
  });
});
