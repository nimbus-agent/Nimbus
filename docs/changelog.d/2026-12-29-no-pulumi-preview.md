- **2026-12-29: The Pulumi preview tool is gone (connectors 0.40.0).** **What changed:** `iac_pulumi_preview` never
  returned a preview: it answered only that the command had ended well. From the gateway it could not run at all,
  because its sandbox gives it no stack directory and no network. The owner decided to drop it until somebody asks for
  it. Its id leaves the list of tools that a teammate may never run on this machine (I26); the verb `preview` stays out
  of the reads that a share file may replay (I27). The connectors now use the same SDK version as the gateway, so the
  gateway no longer installs a second, older copy. **Stated bounds:** `iac_pulumi_up` stays registered and stays refused
  on every door, so Nimbus does nothing with Pulumi today. **Who must act:** nobody.
