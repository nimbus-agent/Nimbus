/**
 * How often each connector's credential was replaced or removed since the gateway started. The executor reads it when
 * it begins to ask about an action and again after the answer: what a person approved for one account must not go to
 * another. No imports: both sides depend on this and on nothing.
 */
const generations = new Map<string, number>();
let restored = 0;

/** An infrastructure run signs in with the clouds' credentials and has none of its own. */
const SIGNS_IN_WITH: Readonly<Record<string, readonly string[]>> = {
  iac: ["aws", "azure", "gcp", "hashicorp_vault"],
};

/** Changes with every new sign-in the actions of `service` would use. */
export function signInGeneration(service: string): number {
  const own = Object.hasOwn(SIGNS_IN_WITH, service) ? (SIGNS_IN_WITH[service] ?? []) : [];
  return [service, ...own].reduce((sum, s) => sum + (generations.get(s) ?? 0), restored);
}

/** Called for every new and every removed credential, with all the connectors that use it. */
export function noteSignInChanged(services: readonly string[]): void {
  for (const service of services) generations.set(service, (generations.get(service) ?? 0) + 1);
}

/** The service a Vault key is named after: also one that is no connector, such as `hashicorp_vault`. */
export function noteVaultKeyChanged(key: string): void {
  noteSignInChanged([key.split(".", 1)[0] ?? key]);
}

/** A backup replaces credentials of any connector, so every open question is refused. */
export function noteCredentialsRestored(): void {
  restored += 1;
}
