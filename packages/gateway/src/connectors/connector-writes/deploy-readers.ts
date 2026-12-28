// packages/gateway/src/connectors/connector-writes/deploy-readers.ts
// The before-state readers (and two guards) of the seven Wave 4 deploy-trigger and mobile-release
// writes (Phase 9.7 D3b): the Vercel redeploy and promote, the Netlify build, the Bitrise and
// Codemagic builds, the TestFlight distribute and the Firebase App Distribution distribute.
//
// Reply shapes. The connector PROJECTS these, so the fixtures follow its source:
// `vercel_project_production_get`, `netlify_deploy_list`, `bitrise_build_latest`,
// `codemagic_build_latest`, `testflight_beta_groups_list` and `testflight_build_groups_get`.
// These return the vendor's JSON as is, so they follow the vendors' documented shapes and are not
// verified against a live account: `vercel_get` (a deployment: `id`/`uid`, `name`, `target`,
// `readyState`, `url`, `createdAt`, `projectId`, `meta`), `netlify_get` (a site: `name`, `url`,
// `build_settings.repo_branch`, `published_deploy`) and `firebase_get` (a release:
// `displayVersion`, `buildVersion`, `createTime`, `releaseNotes.text`). Every value read from a
// reply is read through `before-select.ts` and shown through `excerptHead`, and anything a
// selector cannot find is left out, never invented. A guard fails closed on an unreadable reply.
// Imported BY `deploy-mobile.ts`, so it imports nothing from the row table.

export {
  bitriseLatestReadArgs,
  codemagicLatestReadArgs,
  firebaseReleaseReadArgs,
  selectBitriseLatest,
  selectCodemagicLatest,
  selectFirebaseRelease,
  selectTestflightDistribute,
  TESTFLIGHT_PUBLIC_LINK_GUARD,
  testflightBuildGroupsReadArgs,
  testflightGroupsReadArgs,
} from "./deploy-readers/mobile-release-readers.ts";
export {
  NETLIFY_PRODUCTION_BRANCH_GUARD,
  netlifyDeploysReadArgs,
  netlifySiteReadArgs,
  selectNetlifyBuild,
} from "./deploy-readers/netlify-readers.ts";
export {
  selectVercelPromote,
  selectVercelRedeploy,
  vercelPromoteDeploymentReadArgs,
  vercelPromoteReadArgs,
  vercelRedeployReadArgs,
} from "./deploy-readers/vercel-readers.ts";
