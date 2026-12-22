// Spawners that add hosts to the sandbox allowlist at spawn time, beyond a configured base URL:
// Salesforce, Workday and Apple.

import {
  getValidSalesforceAccessToken,
  getValidSalesforceAuth,
} from "../../../auth/salesforce-access-token.ts";
import { getValidWorkdayAccessToken } from "../../../auth/workday-access-token.ts";
import { Config } from "../../../config.ts";
import { extensionProcessEnv } from "../../../extensions/spawn-env.ts";
import { readConnectorSecret } from "../../connector-vault.ts";
import { manifestWithExtraNetworkHosts, storedUrlHosts } from "../first-party-manifests.ts";
import { connectorSpawn, LAZY_MESH } from "../keys.ts";
import type { MeshSpawnContext } from "../slot.ts";
import { wrapServerSpec } from "../wrap-server-spec.ts";
import type { AccessTokenGetter } from "./access-token-types.ts";
import { occupySlot, reuseLiveClient } from "./slot-occupy.ts";

/**
 * audit-ignore-next-line D11-vault-key (JSDoc reference, not vault-key construction)
 * Starts Salesforce MCP when `salesforce.oauth` is present and a valid access
 * token + instance_url can be resolved. The instance_url is a per-tenant API
 * host discovered at OAuth time, so it is added to the sandbox manifest at spawn
 * via the Jenkins-style extra-hosts pattern (direct wrapServerSpec, not wrap()).
 */
export async function ensureSalesforceMcp(
  ctx: MeshSpawnContext,
  getToken: AccessTokenGetter = getValidSalesforceAccessToken,
): Promise<void> {
  const slotKey = LAZY_MESH.salesforce;
  if (reuseLiveClient(ctx, slotKey)) return;
  const raw = await readConnectorSecret(ctx.vault, "salesforce", "oauth");
  if (raw === null || raw === "") {
    return;
  }
  let auth: { accessToken: string; instanceUrl: string };
  try {
    auth = await getValidSalesforceAuth(
      () => getToken(ctx.vault),
      () => readConnectorSecret(ctx.vault, "salesforce", "oauth"),
    );
  } catch {
    return;
  }
  if (auth.accessToken === "" || auth.instanceUrl === "") {
    return;
  }
  const sfHosts = storedUrlHosts("salesforce", auth.instanceUrl);
  const manifest = manifestWithExtraNetworkHosts(
    "salesforce",
    sfHosts,
    // The instance URL arrives in the OAuth token response, so Salesforce chose it, not the owner.
    { ownerConfigured: [] },
  );
  occupySlot(ctx, slotKey, "salesforce", {
    salesforce: wrapServerSpec(
      {
        ...connectorSpawn("salesforce"),
        env: extensionProcessEnv({
          SALESFORCE_ACCESS_TOKEN: auth.accessToken,
          SALESFORCE_INSTANCE_URL: auth.instanceUrl,
        }),
      },
      manifest,
      ctx.sandboxCwd,
    ),
  });
}

/**
 * audit-ignore-next-line D11-vault-key (JSDoc reference, not vault-key construction)
 * Starts Workday MCP when `workday.oauth` is present, a valid access token can
 * be resolved, and the tenant host + tenant name are configured. The per-tenant
 * host is added to the sandbox manifest at spawn via the Salesforce-style
 * extra-hosts pattern (direct wrapServerSpec, not wrap()).
 */
export async function ensureWorkdayMcp(
  ctx: MeshSpawnContext,
  getToken: AccessTokenGetter = getValidWorkdayAccessToken,
): Promise<void> {
  const slotKey = LAZY_MESH.workday;
  if (reuseLiveClient(ctx, slotKey)) return;
  const raw = await readConnectorSecret(ctx.vault, "workday", "oauth");
  if (raw === null || raw === "") {
    return;
  }
  const tenantHost = Config.workdayTenantHost.trim();
  const tenant = Config.workdayTenant.trim();
  if (tenantHost === "" || tenant === "") {
    return;
  }
  let accessToken: string;
  try {
    accessToken = await getToken(ctx.vault);
  } catch {
    return;
  }
  if (accessToken === "") {
    return;
  }
  const hosts = storedUrlHosts("workday", tenantHost);
  const manifest = manifestWithExtraNetworkHosts("workday", hosts, { ownerConfigured: hosts });
  occupySlot(ctx, slotKey, "workday", {
    workday: wrapServerSpec(
      {
        ...connectorSpawn("workday"),
        env: extensionProcessEnv({
          WORKDAY_ACCESS_TOKEN: accessToken,
          WORKDAY_TENANT_HOST: tenantHost,
          WORKDAY_TENANT: tenant,
        }),
      },
      manifest,
      ctx.sandboxCwd,
    ),
  });
}

/**
 * Starts the iCloud Mail (IMAP/SMTP) + iCloud Calendar (CalDAV) MCP when BOTH
 * `apple.icloud_email` AND `apple.icloud_app_password` are present in the Vault
 * (the single app-specific password authenticates all three protocols). The
 * iCloud IMAP (993) / SMTP (587) hosts are on non-443 ports, so their concrete
 * `imap.mail.me.com:993` / `smtp.mail.me.com:587` host:port entries are added to
 * the sandbox network allow-list at spawn time, mirroring phase3AddImapMcp;
 * `caldav.icloud.com` is declared statically in the apple manifest. (The
 * per-account `p##-caldav.icloud.com` partition host is resolved at runtime
 * inside server.ts; under per-host gating (Linux) CalDAV degrades — see the apple
 * manifest note.)
 */
export async function ensureAppleMcp(ctx: MeshSpawnContext): Promise<void> {
  const slotKey = LAZY_MESH.apple;
  if (reuseLiveClient(ctx, slotKey)) return;
  const email = await readConnectorSecret(ctx.vault, "apple", "icloud_email");
  const appPw = await readConnectorSecret(ctx.vault, "apple", "icloud_app_password");
  if (email === null || email === "" || appPw === null || appPw === "") {
    return;
  }
  // iCloud IMAP/SMTP are fixed, non-443 host:port endpoints (993 / 587); add
  // them to the apple manifest's network allow-list at spawn.
  const appleManifest = manifestWithExtraNetworkHosts(
    "apple",
    ["imap.mail.me.com:993", "smtp.mail.me.com:587"],
    { ownerConfigured: [] },
  ); // fixed endpoints written in code
  occupySlot(ctx, slotKey, "apple", {
    apple: wrapServerSpec(
      {
        ...connectorSpawn("apple"),
        env: extensionProcessEnv({
          APPLE_ICLOUD_EMAIL: email,
          APPLE_ICLOUD_APP_PASSWORD: appPw,
        }),
      },
      appleManifest,
      ctx.sandboxCwd,
    ),
  });
}
