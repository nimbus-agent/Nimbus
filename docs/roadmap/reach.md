# Reach (the owner's track)

Part of the [Nimbus Roadmap](../roadmap.md).

Beside the spine, not a slot in it. Nimbus has shipped far more than it has been shown to anyone, and the items below are the ones no amount of code could finish. On 2026-11-12 the owner took them on, to be done within three months (owner ruling OR-ECO-2, [§ Direction](../roadmap.md#direction)).

- [ ] **Signing certificates bought** [NEW] — an Apple Developer Program membership and a Windows code-signing certificate. The signed desktop release below waits on this. *(Note 2026-11-30: with Desktop Distribution moved to Phase 9, the desktop release is the first thing that needs the Apple enrollment; Phase 18, the Mobile Companion, reuses it for its App Store submission.)*
- [ ] **The signed desktop release and a working auto-update** — [Phase 9](./phase-09-desktop-distribution.md#phase-9--desktop-distribution) shipped the *`build-ui` release-pipeline job*, both *`invokeInstaller`* rows and the *Desktop smoke pass*; *macOS Gatekeeper notarization* and *Windows Authenticode signing* are open in [Desktop code signing](./desktop-code-signing.md#desktop-code-signing-a-separate-owner-item). The desktop app is also an approval surface for [Phase 28](./phase-28-the-agent-door.md#phase-28--the-agent-door) (2026-12-23).
- [ ] **`registry.nimbus-agent.dev` live, with the official packs** — the existing [owner's open items](../roadmap.md#owners-open-items) for hosting, the liveness setup and the curated starter packs, which stay where they are.
- [ ] **A private alpha** [NEW] — five to ten engineers, each watched through a first run; what goes wrong is filed as issues; each is asked again after two weeks.
- [ ] **The positioning switch** [NEW] — the README headline, the docs site, the repository description, the store listings and the MCP Registry description change in the release that ships the agent door, not before. The copy is held in [`launch-messaging.md`](../launch-messaging.md).
- [ ] **The public launch** [NEW] — the owner's post and the owner's replies, with the agent door shown on the demo data.
- [ ] **Listings** [NEW] — each agent's plugin directory, the MCP Registry entry (active since 2026-08-20) and the curated lists.
- [ ] **Reconcile or retire the ecosystem landscape** [NEW] (added 2026-11-12; moved from Carried into S7, 2026-11-26) — [`ecosystem-roadmap.md`](../ecosystem-roadmap.md) (drafted 2026-08-02) still holds live design constraints (its non-goals and its cross-cutting decisions) beside clusters that have since shipped. Check each cluster against the tree, move what is still true to the document that owns it, then retire the file.

**What "reached" would look like, 90 days after the public launch.** Aspirations, written down so they can be missed: ten alpha users of whom five still use it after two weeks; 500 stars; 25 issues or discussions opened by people other than the owner; five merged pull requests from outside; three third-party packages in the registry.
