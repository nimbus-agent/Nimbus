- **2026-12-23: `[mcp_sink] approve_in = "desktop"` keeps approvals of agent proposals in the desktop app (part of `I28`; no schema change).**
  What changed: with the setting on, an agent with a shell can no longer approve its own proposal with `nimbus approvals <id>`. The gateway refuses every connection that did not declare `ui`, before it checks or starts a connector. Reading and declining still work everywhere. The default stays `"anywhere"`.
  Stated bounds: a program running under your account can still edit `nimbus.toml`, or declare itself the app. The setting is read when the gateway starts.
  Who must act: nobody.
