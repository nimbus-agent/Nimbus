import { describe, expect, test } from "bun:test";
import type { ServiceIdentityResolution } from "./service-identity/types.ts";
import { buildServiceIdentityResolver } from "./service-identity.ts";
import { baseConfig, configs } from "./testing/service-identity.test-helpers.ts";

const service = (serviceId: string, over: Parameters<typeof baseConfig>[0] = {}) =>
  baseConfig({ repos: [], pagerdutyServices: [], ...over, serviceId });
const CHECKOUT = service("checkout", { alertServices: ["checkout-api", "Web Checkout"] });

const bound = (serviceId: string): ServiceIdentityResolution => ({ kind: "bound", serviceId });
const UNKNOWN: ServiceIdentityResolution = { kind: "unknown" };
const EXCLUDED: ServiceIdentityResolution = { kind: "excluded" };

function resolved(
  metadata: Record<string, unknown>,
  cfg = [CHECKOUT],
  item = { service: "prometheus", type: "alert" },
): ServiceIdentityResolution {
  return buildServiceIdentityResolver(configs(...cfg))({ ...item, metadata });
}

describe("which service a monitoring alert is about", () => {
  test("its label names the service or one of its alert_services, in any case", () => {
    for (const label of [
      "checkout",
      " Checkout ",
      "checkout-api",
      "CHECKOUT-API",
      "web checkout",
    ]) {
      expect(resolved({ alert_service: label })).toEqual(bound("checkout"));
    }
    for (const label of ["cart", "check", "", "  ", null, 5, ["checkout"]]) {
      expect(resolved({ alert_service: label })).toEqual(UNKNOWN);
    }
    expect(resolved({})).toEqual(UNKNOWN);
  });

  test("two services that claim one name: the first in the settings, and one warning", () => {
    const warnings: unknown[] = [];
    const resolve = buildServiceIdentityResolver(
      configs(CHECKOUT, service("checkout-api"), service("cart", { alertServices: ["Cart"] })),
      (w) => warnings.push(w),
    );
    const alert = (alert_service: string, environment = "") =>
      resolve({
        service: "prometheus",
        type: "alert",
        metadata: { alert_service, environment },
      });
    expect(alert("checkout-api", "staging")).toEqual(EXCLUDED);
    expect(warnings).toEqual([]);
    expect(alert("Checkout-API")).toEqual(bound("checkout"));
    expect(alert("checkout-api")).toEqual(bound("checkout"));
    expect(alert("cart")).toEqual(bound("cart"));
    expect(warnings).toEqual([
      {
        bindingKind: "alert_service",
        key: "checkout-api",
        chosenServiceId: "checkout",
        candidateServiceIds: ["checkout", "checkout-api"],
      },
    ]);
  });

  test("an alert of an environment the service is not deployed to is left out", () => {
    const at = (environment: unknown, over: Parameters<typeof baseConfig>[0] = {}) =>
      resolved({ alert_service: "checkout", environment }, [service("checkout", over)]);
    for (const own of ["", " ", undefined, "prod", "Production", " PROD "]) {
      expect(at(own)).toEqual(bound("checkout"));
    }
    expect(at("staging")).toEqual(EXCLUDED);
    expect(at("staging", { deployEnvironments: ["production", "Staging"] })).toEqual(
      bound("checkout"),
    );
    expect(resolved({ alert_service: "cart", environment: "staging" })).toEqual(UNKNOWN);
  });

  test("of two services with one name, the one deployed to that environment gets it", () => {
    const warnings: unknown[] = [];
    const resolve = buildServiceIdentityResolver(
      configs(
        service("checkout-prod", { alertServices: ["checkout"] }),
        service("checkout-staging", {
          alertServices: ["checkout"],
          deployEnvironments: ["staging"],
        }),
      ),
      (w) => warnings.push(w),
    );
    const at = (environment: string) =>
      resolve({
        service: "prometheus",
        type: "alert",
        metadata: { alert_service: "checkout", environment },
      });
    expect(at("staging")).toEqual(bound("checkout-staging"));
    expect(at("prod")).toEqual(bound("checkout-prod"));
    expect(at("test")).toEqual(EXCLUDED);
    expect(warnings).toEqual([]);
    expect(at("")).toEqual(bound("checkout-prod"));
    expect(warnings).toHaveLength(1);
  });

  test("the same key on any other item means nothing", () => {
    for (const item of [
      { service: "jira", type: "alert" },
      { service: "prefect", type: "deployment" },
      { service: "prometheus", type: "incident" },
    ]) {
      expect(resolved({ alert_service: "checkout" }, [CHECKOUT], item)).toEqual(UNKNOWN);
    }
  });
});

describe("which service a CloudWatch alarm is about", () => {
  const API = service("api", { cloudwatchAlarms: ["checkout-*", "My Alarm"] });
  const alarm = (alert_name: unknown, cfg = [API]) =>
    resolved({ alert_name, alert_service: "" }, cfg, { service: "cloudwatch", type: "alert" });

  test("the one whose cloudwatch_alarms match its name, upper and lower case counting", () => {
    for (const name of ["checkout-5xx", "checkout-", "My Alarm"]) {
      expect(alarm(name)).toEqual(bound("api"));
    }
    for (const name of ["Checkout-5xx", "my alarm", "a checkout-5xx", "api", "", null, 5]) {
      expect(alarm(name)).toEqual(UNKNOWN);
    }
  });

  test("a name with several spaces, or of the longest kind, is matched as it is written", () => {
    const long = `${"x".repeat(250)}-5xx`;
    const cfg = service("api", { cloudwatchAlarms: ["payments  errors", long] });
    for (const name of ["payments errors", long]) expect(alarm(name, [cfg])).toEqual(bound("api"));
  });

  test("the patterns are for CloudWatch only, and other tools' names are not for it", () => {
    expect(resolved({ alert_name: "checkout-5xx" }, [API])).toEqual(UNKNOWN);
    const item = { service: "cloudwatch", type: "log_group" };
    expect(resolved({ alert_name: "checkout-5xx" }, [API], item)).toEqual(UNKNOWN);
  });

  test("two services that claim one alarm: the first in the settings, and one warning", () => {
    const warnings: unknown[] = [];
    const resolve = buildServiceIdentityResolver(
      configs(API, service("web", { cloudwatchAlarms: ["*-5xx"] })),
      (w) => warnings.push(w),
    );
    const item = { service: "cloudwatch", type: "alert", metadata: { alert_name: "checkout-5xx" } };
    expect(resolve(item)).toEqual(bound("api"));
    expect(resolve(item)).toEqual(bound("api"));
    expect(warnings).toEqual([
      {
        bindingKind: "cloudwatch_alarm",
        key: "checkout-5xx",
        chosenServiceId: "api",
        candidateServiceIds: ["api", "web"],
      },
    ]);
  });
});
