- **2026-12-29: the front page of the repository is short.** `docs/README.md` had grown to 112 KB. **What changed:** it is
  29 KB now and says what Nimbus is, how to install it, what to ask, and what it guards. The rest moved word for word:
  the commands by task to `docs/everyday-use.md`, what each phase brought to `docs/shipped.md`, building from source to
  `docs/build-from-source.md`, the connectors by phase to `docs/connectors/README.md`, the first run and the folders of
  settings and data to `docs/cli/configuration.md`, installing on Linux without `sudo` or without a desktop to
  `docs/install.md`, and the tech stack to `docs/architecture/directory-structure.md`. Pages that held an older copy have the
  newer text: `docs/cross-platform.md` said that autostart was missing (the desktop app has it), and `docs/testing.md`
  counted the static rules up to D31. The check for command names reads the new pages too, and the check for invariant
  and rule ranges reads `docs/shipped.md`, `docs/testing.md` and `docs/SECURITY.md`.
  **Stated bounds:** a link from outside to a section that moved opens the front page at its top.
  **Who must act:** nobody who uses Nimbus. A contributor describes a shipped slice in `docs/shipped.md`.
