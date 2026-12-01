import { expect, test } from "bun:test";

import { parseNimbusCiServiceToml, parseNimbusDoraToml } from "./service-config-toml.ts";

const toml = (header: string, line: string) =>
  `[${header}.payments]\nrepos = ["github:acme/payments"]\n${line}\n`;

for (const [header, parse] of [
  ["ci.service", parseNimbusCiServiceToml],
  ["metrics.dora", parseNimbusDoraToml],
] as const) {
  test(`[${header}] catalog_ref parses to its normalized ref; absent is null`, () => {
    expect(parse(toml(header, 'catalog_ref = "Pay-v2"')).get("payments")?.catalogRef).toBe(
      "component:default/pay-v2",
    );
    expect(parse(toml(header, "")).get("payments")?.catalogRef).toBeNull();
  });

  test(`[${header}] a malformed catalog_ref is a config error`, () => {
    expect(() => parse(toml(header, 'catalog_ref = "a/b/c"'))).toThrow(
      "[" + header + ".payments].catalog_ref must be [kind:][namespace/]name",
    );
  });
}
