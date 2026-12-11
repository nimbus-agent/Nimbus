# scripts/release/winget-sync-fork.ps1 — sync the WINGET_PAT owner's winget-pkgs fork with upstream
# before wingetcreate submits, so a failure names its cause. Run with GH_TOKEN = WINGET_PAT, by
# publish-package-managers.yml (headless) and publish-desktop-channels.yml (desktop).
#
# wingetcreate syncs the fork itself, but when that fails it reports only "The forked repository
# could not be synced with the upstream commits". The usual cause is scope: GitHub refuses a
# token-attributed write that touches `.github/workflows/` unless the PAT carries `workflow`, and
# winget-pkgs commits workflow files regularly. A `public_repo`-only PAT therefore publishes until
# the first such upstream commit, then fails every release (winget sat at 1.19.1 from v1.20.0
# through v1.26.0 this way). Idempotent: a fork level with upstream is a no-op, and a missing fork
# is not an error (wingetcreate creates it on the first submission).
$login = gh api user --jq .login
if ($LASTEXITCODE -ne 0) {
  Write-Output "::error::WINGET_PAT was rejected by the GitHub API: it is revoked or expired. Re-issue it (classic PAT, 'public_repo' + 'workflow')."
  exit 1
}
$fork = "$login/winget-pkgs"
$branch = gh api "repos/$fork" --jq .default_branch 2>$null
if ($LASTEXITCODE -ne 0) {
  Write-Output "No $fork yet: wingetcreate will create it on submit."
  exit 0
}
$out = gh api -X POST "repos/$fork/merge-upstream" -f "branch=$branch" 2>&1 | Out-String
if ($LASTEXITCODE -ne 0) {
  Write-Output $out
  Write-Output "::error::Could not sync $fork ($branch) with microsoft/winget-pkgs. The usual cause is a WINGET_PAT missing the 'workflow' scope: upstream commits touch .github/workflows/, and GitHub refuses to replay those without it. Re-issue the classic PAT with BOTH 'public_repo' and 'workflow' (https://github.com/settings/tokens), or sync the fork by hand and re-run this workflow."
  exit 1
}
Write-Output $out
