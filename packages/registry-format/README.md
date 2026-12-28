# @nimbus-dev/registry-format

Pure, runtime-neutral rules for the Nimbus extension registry (manifest, signing, tarball and index
formats). One source of truth shared by the gateway, the CLI and the registry CI action.

This package must stay free of Bun APIs and must not import from `packages/gateway`, `packages/cli`
or `packages/ui` (enforced by the `registry-format-is-pure` dependency-cruiser rule).

It also holds the list of every `nimbus.toml` table and key (`src/known-settings-list.ts`) and the
function that finds the ones nothing reads. Import them from
`@nimbus-dev/registry-format/known-settings`, not from the main entry: the registry action bundles
that entry and must not change with every new setting. `nimbus config validate` and
`nimbus config set` share the list, so add a new setting there in the same change as the code that
reads it. Tests in `packages/gateway/src/config/known-settings.derived.test.ts` fail when one is
missing.
