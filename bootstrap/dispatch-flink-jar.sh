#!/usr/bin/env bash
# bootstrap/dispatch-flink-jar.sh — first-deploy step: build + upload the Flink
# shadowJar by dispatching the `flink-deploy` GitHub workflow (workflow_dispatch).
# MSF validates the JAR the moment WosFlinkStack creates the application, so the
# JAR must already sit in the artifacts bucket BEFORE the full backend deploy.
# Needs the WOS_DEPLOY_ROLE + WOS_ARTIFACTS_BUCKET repo variables (the workflow
# assumes the deploy role and uploads to that bucket) — set them first with
# `just bootstrap-ci-vars`. `just bootstrap-flink-jar`.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
# shellcheck source=bootstrap/_common.sh
source bootstrap/_common.sh
require_gh

for v in WOS_DEPLOY_ROLE WOS_ARTIFACTS_BUCKET; do
  gh variable get "$v" >/dev/null 2>&1 \
    || wos_die "repo variable $v isn't set — run 'just bootstrap-ci-vars' first
       (needs WosCiStack + WosCoreStack deployed via 'just bootstrap-deploy-core')."
done

echo "Dispatching the 'flink-deploy' workflow on main (shadowJar -> upload to the artifacts bucket)…"
gh workflow run flink-deploy.yml --ref main

echo "Waiting for the run to register…"
run_id=""
for _ in $(seq 1 15); do
  run_id="$(gh run list --workflow flink-deploy.yml --event workflow_dispatch \
    --limit 1 --json databaseId --jq '.[0].databaseId' 2>/dev/null || true)"
  [[ -n "$run_id" ]] && break
  sleep 2
done

if [[ -z "$run_id" ]]; then
  echo "Dispatched, but couldn't find the run to watch. Check: gh run list --workflow flink-deploy.yml" >&2
  exit 0
fi

echo "Watching run $run_id (Ctrl-C stops watching, not the run)…"
if gh run watch "$run_id" --exit-status; then
  echo
  echo "Flink JAR uploaded. Next: just bootstrap-deploy-backend --confluent-bootstrap <server:9092>"
else
  wos_die "the flink-deploy workflow failed — inspect it: gh run view $run_id --log-failed"
fi
