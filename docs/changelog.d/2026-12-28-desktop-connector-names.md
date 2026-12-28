- **2026-12-28: The desktop app calls each connector by its name: "Google Drive", not `google_drive`.**
  What changed: the dashboard had its own table of names. It fitted 26 of the 127 built-in connectors; the other 101,
  Google Drive, GitHub Actions and New Relic among them, showed their id. The tray's Connectors menu and Settings →
  Connectors showed only ids. All three now use the names the gateway's catalog gives, and list the connectors in the
  order of those names. In Settings, hovering a name shows the id that `nimbus connector` commands take.
  An installed extension shows its id beside its name, because its author chose the name: one called "GitHub" must not
  look like the built-in connector. The setup page of a role pack shows a suggested extension the same way.
  While the dashboard was open, the tray's menu was rebuilt every 30 seconds, which could close it while in use. It is
  now rebuilt only when a connector's name or state changes.
  Stated bounds: the ids stay where you must type them (Settings → Data → Delete) and in the audit log. A desktop app
  connected to a gateway without a catalog shows ids.
  Who must act: nobody.
