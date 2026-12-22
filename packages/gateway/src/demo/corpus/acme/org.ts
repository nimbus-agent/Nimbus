/** Acme's people and services. Nothing here is real: every domain is `.example`. */

import type { DemoPerson, DemoService } from "../types.ts";

const person = (key: string, first: string, last: string): DemoPerson => ({
  key,
  email: `${first.toLowerCase()}.${last.toLowerCase()}@acme.example`,
  displayName: `${first} ${last}`,
  githubLogin: `${first.toLowerCase()}-${last.toLowerCase()}`,
  slackHandle: first.toLowerCase(),
});

export const PEOPLE: readonly DemoPerson[] = [
  person("sam", "Sam", "Rivera"), // the demo persona ("me")
  person("dana", "Dana", "Okafor"),
  person("lee", "Lee", "Chen"),
  person("priya", "Priya", "Nair"),
  person("marco", "Marco", "Bianchi"),
  person("yuki", "Yuki", "Tanaka"),
  person("omar", "Omar", "Haddad"),
  person("ines", "Ines", "Duarte"),
];

export const SERVICES: readonly DemoService[] = [
  { id: "payment-service", repo: "acme/payments", pagerdutyServiceId: "PPAYDEMO" },
  { id: "checkout-web", repo: "acme/checkout-web", pagerdutyServiceId: "PCHKDEMO" },
  { id: "ledger-worker", repo: "acme/ledger", pagerdutyServiceId: "PLEDDEMO" },
];

export function emailOf(key: string): string {
  const p = PEOPLE.find((x) => x.key === key);
  if (p === undefined) throw new Error(`acme corpus: unknown person ${key}`);
  return p.email;
}
