#!/usr/bin/env bash
# bootstrap/deploy-core.sh — first-deploy step 1: the permanent core stack
# (S3 + DynamoDB + SSM) plus the CI stack (the OIDC deploy role). Deploying
# WosCiStack now is what unblocks everything downstream — its DeployRoleArn is
# the gate on the Flink JAR upload and every CI deploy (.github/workflows/*.yml
# skip their deploy jobs until vars.WOS_DEPLOY_ROLE is set). Idempotent.
#   just bootstrap-deploy-core
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
# shellcheck source=bootstrap/_common.sh
source bootstrap/_common.sh
require_aws

echo "cdk bootstrap (once per account/region; no-op if already done)…"
( cd infra && npx cdk bootstrap "aws://${WOS_ACCOUNT_ID}/${AWS_REGION}" )

echo "Deploying WosCoreStack + WosCiStack…"
# shellcheck disable=SC2046 # kafka_bootstrap_ctx is a space-free two-token arg
( cd infra && npx cdk deploy WosCoreStack WosCiStack --require-approval never $(kafka_bootstrap_ctx) )

echo
echo "Done. Next: just bootstrap-ci-vars"
echo "  (sets WOS_ARTIFACTS_BUCKET + WOS_DEPLOY_ROLE + WOS_LEDGER_TABLE from these outputs)"
