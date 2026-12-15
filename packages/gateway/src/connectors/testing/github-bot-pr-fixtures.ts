/** Bot PR titles and bodies recorded from real Dependabot and Renovate PRs (2026-12-15), trimmed;
 * rows and bodies marked SYNTHETIC are hand-built from the documented formats. */

export const DEPENDABOT_SINGLE_BODY = [
  "Bumps [stefanzweifel/git-auto-commit-action](https://github.com/stefanzweifel/git-auto-commit-action) from 7.2.1 to 7.3.0.",
  "<details>",
  "<summary>Commits</summary>",
  "<ul>",
  '<li><a href="https://github.com/stefanzweifel/git-auto-commit-action/commit/abc">abc</a> fix (<a href="https://redirect.github.com/x/y/issues/1">#1</a>)</li>',
  "</ul>",
  "</details>",
  "<br />",
].join("\n");

export const DEPENDABOT_SHA_BODY = [
  "Bumps [disko](https://github.com/nix-community/disko) from `b4b178f` to `e1bafa5`.",
  "<details>",
  "<summary>Commits</summary>",
  "</details>",
].join("\n");

export const DEPENDABOT_GROUP_BODY = [
  "Bumps the eslint group with 3 updates: [eslint](https://github.com/eslint/eslint), [@eslint/js](https://github.com/eslint/eslint/tree/HEAD/packages/js) and [eslint-plugin-x](https://github.com/o/eslint-plugin-x).",
  "",
  "Updates `eslint` from 9.1.0 to 9.2.0",
  "<details>",
  "<summary>Release notes</summary>",
  "</details>",
  "",
  "Updates `@eslint/js` from 9.1.0 to 9.2.0",
  "",
  "Updates `eslint-plugin-x` from 1.0.0 to 2.0.0",
].join("\n");

export function renovateTable(
  header: string,
  sep: string,
  rows: readonly string[],
  after = "",
): string {
  return [
    "This PR contains the following updates:",
    "",
    header,
    sep,
    ...rows,
    "",
    after,
    "### Release Notes",
  ].join("\n");
}

export const RENOVATE_ORDER_A = renovateTable(
  "| Package | Change | [Age](https://docs.renovatebot.com/merge-confidence/) | [Confidence](https://docs.renovatebot.com/merge-confidence/) | Type | Update |",
  "|---|---|---|---|---|---|",
  [
    "| [github.com/coder/websocket](https://redirect.github.com/coder/websocket) | `v1.8.15` → `v1.8.16` | ![age](https://developer.mend.io/api/mc/badges/age/go/github.com%2fcoder%2fwebsocket/v1.8.16?slim=true) | ![confidence](https://developer.mend.io/api/mc/badges/confidence/go/github.com%2fcoder%2fwebsocket/v1.8.15/v1.8.16?slim=true) | require | patch |",
    // SYNTHETIC: the real actions/go-versions row has Type `uses-with` (next row); this one says `action`.
    "| [go](https://redirect.github.com/actions/go-versions) | `1.27.4` → `1.27.5` | ![age](https://developer.mend.io/api/mc/badges/age/github-releases/actions%2fgo-versions/1.27.5?slim=true) | ![confidence](x) | action | patch |",
    "| [go](https://redirect.github.com/actions/go-versions) | `1.27.4` → `1.27.6` | ![age](https://developer.mend.io/api/mc/badges/age/github-releases/actions%2fgo-versions/1.27.5?slim=true) | ![confidence](x) | uses-with | patch |",
    "| [golang](https://hub.docker.com/_/golang) ([source](https://redirect.github.com/docker-library/golang)) | `1.27.4-alpine` → `1.27.5-alpine` | ![age](https://developer.mend.io/api/mc/badges/age/docker/golang/1.27.5?slim=true) | ![confidence](x) | stage | patch |",
    "| [golang.org/x/sys](https://pkg.go.dev/golang.org/x/sys) | [`v0.50.0` → `v0.51.0`](https://cs.opensource.google/go/x/sys/+/refs/tags/v0.50.0...refs/tags/v0.51.0) | ![age](https://developer.mend.io/api/mc/badges/age/golang-version/x/0.51.0?slim=true) | ![confidence](x) | require | minor |",
  ],
);

export const RENOVATE_ORDER_B = renovateTable(
  "| Package | Type | Update | Change |",
  "|---|---|---|---|",
  [
    "| [cachix/install-nix-action](https://redirect.github.com/cachix/install-nix-action) | action | patch | `v32.1.0` → `v32.1.1` |",
    "| [socket2](https://redirect.github.com/rust-lang/socket2) | dependencies | patch | `0.6.5` → `0.6.7` |",
    "| [tokio](https://tokio.rs) ([source](https://redirect.github.com/tokio-rs/tokio)) | dev-dependencies | patch | `1.54.1` → `1.54.2` |",
    "| [tokio](https://tokio.rs) ([source](https://redirect.github.com/tokio-rs/tokio)) | dependencies | patch | `1.54.1` → `1.54.2` |",
  ],
);

export const RENOVATE_BADGES_NPM = renovateTable(
  "| Package | Change | [Age](https://docs.renovatebot.com/merge-confidence/) | [Confidence](https://docs.renovatebot.com/merge-confidence/) |",
  "|---|---|---|---|",
  [
    "| [@fontsource/quicksand](https://fontsource.org/fonts/quicksand) ([source](https://redirect.github.com/fontsource/font-files/tree/HEAD/fonts/google/quicksand)) | [`5.3.0` → `5.3.1`](https://renovatebot.com/diffs/npm/@fontsource%2fquicksand/5.3.0/5.3.1) | ![age](https://developer.mend.io/api/mc/badges/age/npm/@fontsource%2fquicksand/5.3.1?slim=true) | ![confidence](x) |",
    "| [jsdom](https://redirect.github.com/jsdom/jsdom) | `31.1.0` -> `31.2.0` | ![age](https://developer.mend.io/api/mc/badges/age/npm/jsdom/31.2.0?slim=true) | ![confidence](x) |",
  ],
);

export const RENOVATE_NO_BADGES = renovateTable("| Package | Change |", "|---|---|", [
  "| `lodash` | 4.17.20 → 4.17.21 |",
  "| left-pad | `^1.0.0` → `^1.3.0` |",
]);
