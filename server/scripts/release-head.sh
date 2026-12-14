#!/usr/bin/env bash
# Reject reruns of superseded releases, including runs queued behind another deploy.
set -euo pipefail
branch=${1:?expected branch}
[[ "$branch" == demo || "$branch" == master ]]
[[ "$GITHUB_REPOSITORY" == asterayx/ardelva && "$GITHUB_REF" == "refs/heads/$branch" ]]
[[ "$GITHUB_SHA" == "$(git rev-parse HEAD)" ]]
latest=$(gh api "repos/$GITHUB_REPOSITORY/branches/$branch" --jq .commit.sha)
if [[ "$latest" != "$GITHUB_SHA" ]]; then
  echo "::error::$branch has advanced. Run the workflow on the latest revision."
  exit 1
fi
if [[ "$branch" == master ]]; then
  # Only a merged PR can be released. The API also lists unmerged/associated PRs.
  gh api "repos/$GITHUB_REPOSITORY/commits/$GITHUB_SHA/pulls" |
    jq -e --arg sha "$GITHUB_SHA" --arg repo "$GITHUB_REPOSITORY" \
      'any(.[]; .merged_at != null and .base.repo.full_name==$repo and .base.ref=="master"
        and .head.repo.full_name==$repo and .head.ref=="demo" and .merge_commit_sha==$sha)' >/dev/null ||
    { echo "::error::Production requires the result of a merged demo to master PR from this repository."; exit 1; }
fi
