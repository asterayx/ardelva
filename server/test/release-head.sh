#!/usr/bin/env bash
# Exercise release selection without network calls or deployment credentials.
set -euo pipefail
cd "$(dirname "$0")/.."
export GITHUB_REPOSITORY=asterayx/ardelva
GITHUB_SHA=$(git rev-parse HEAD)
export GITHUB_SHA
gh() {
  case "$2" in
    */branches/*) echo "${REMOTE_HEAD:-$GITHUB_SHA}" ;;
    */pulls) echo "${PRS:-[]}" ;;
    *) exit 2 ;;
  esac
}
export -f gh
reject() {
  if bash scripts/release-head.sh "$1" >/dev/null 2>&1; then
    echo "Unexpected release allowed for $1" >&2
    exit 1
  fi
}
export GITHUB_REF=refs/heads/demo
bash scripts/release-head.sh demo
reject master
REMOTE_HEAD=stale reject demo
GITHUB_REF=refs/heads/feature reject demo
GITHUB_REPOSITORY=other/repo reject demo
export GITHUB_REF=refs/heads/master
reject demo
reject master
PRS=$(jq -nc --arg sha "$GITHUB_SHA" '[{head:{repo:{full_name:"asterayx/ardelva"},ref:"demo"},base:{repo:{full_name:"asterayx/ardelva"},ref:"master"},merged_at:"2026-01-01",merge_commit_sha:$sha}]')
export PRS
bash scripts/release-head.sh master
REMOTE_HEAD=stale reject master
PRS=$(jq '.[0].merged_at=null' <<< "$PRS") reject master
PRS=$(jq '.[0].base.ref="demo"' <<< "$PRS") reject master
PRS=$(jq '.[0].merge_commit_sha="different"' <<< "$PRS") reject master
PRS=$(jq '.[0].head.ref="feature/other"' <<< "$PRS") reject master
PRS=$(jq '.[0].head.repo.full_name="fork/ardelva"' <<< "$PRS") reject master
PRS=$(jq '.[0].head.repo=null' <<< "$PRS") reject master
echo "Release branch, head and PR checks passed"
