#!/usr/bin/env bash
# tools/bin/live-up.sh — start the MSF Flink application for a live trip
# (PRD §11.2). Restores from the latest snapshot (savepoint) when one exists —
# teaching note #5: stop-with-savepoint + restore is the Flink state muscle.
# Billing: 2-KPU minimum ≈ $5.30/day while RUNNING (PRD §16.3).
set -euo pipefail

APP_NAME="${WOS_MSF_APP:-wos-stream-intelligence}"
REGION="${AWS_REGION:-us-east-1}"

if ! command -v aws >/dev/null 2>&1; then
  echo "live-up: the aws CLI is not installed." >&2
  echo "         Install it (https://docs.aws.amazon.com/cli/) and run 'aws configure'." >&2
  exit 1
fi

if ! aws sts get-caller-identity --region "$REGION" >/dev/null 2>&1; then
  echo "live-up: the aws CLI has no working credentials for region $REGION." >&2
  echo "         Run 'aws configure' (or set AWS_PROFILE / SSO login) and retry." >&2
  exit 1
fi

STATUS="$(aws kinesisanalyticsv2 describe-application \
  --application-name "$APP_NAME" --region "$REGION" \
  --query 'ApplicationDetail.ApplicationStatus' --output text 2>/dev/null || true)"

if [[ -z "$STATUS" || "$STATUS" == "None" ]]; then
  echo "live-up: MSF application '$APP_NAME' not found in $REGION." >&2
  echo "         Deploy it first (see flink/README.md) or point WOS_MSF_APP at the right name." >&2
  exit 1
fi

case "$STATUS" in
  RUNNING)
    echo "live-up: '$APP_NAME' is already RUNNING — nothing to do."
    exit 0
    ;;
  READY) ;;
  *)
    echo "live-up: '$APP_NAME' is in state $STATUS — wait until it settles to READY, then retry." >&2
    exit 1
    ;;
esac

# Preflight: refuse to start while Confluent credentials are placeholders —
# the job would reach RUNNING and then fail authentication against Confluent
# (found the hard way, 2026-07-06). Two generations of placeholder to catch:
#  • pre-secret.arn deployments carried literal "set-after-confluent-signup"
#    SASL properties in the wos.flink group;
#  • current deployments carry secret.arn, but the secret itself holds
#    "pending-confluent-api-key" until `just bootstrap-secrets` runs.
PROPS_QUERY="ApplicationDetail.ApplicationConfigurationDescription.EnvironmentPropertyDescriptions.PropertyGroupDescriptions[?PropertyGroupId=='wos.flink'].PropertyMap | [0]"

if aws kinesisanalyticsv2 describe-application \
  --application-name "$APP_NAME" --region "$REGION" \
  --query "$PROPS_QUERY" --output text 2>/dev/null | grep -q 'set-after-confluent-signup'; then
  echo "live-up: '$APP_NAME' still has placeholder SASL runtime properties (set-after-confluent-signup)." >&2
  echo "         The job can't authenticate to Confluent. The fix is on main (the job reads the" >&2
  echo "         WosBusStack secret via secret.arn) — dispatch backend-deploy, then flink-deploy." >&2
  exit 1
fi

SECRET_ARN="$(aws kinesisanalyticsv2 describe-application \
  --application-name "$APP_NAME" --region "$REGION" \
  --query "$PROPS_QUERY.\"secret.arn\"" --output text 2>/dev/null || true)"

if [[ -n "$SECRET_ARN" && "$SECRET_ARN" != "None" ]]; then
  if SECRET_STRING="$(aws secretsmanager get-secret-value \
    --secret-id "$SECRET_ARN" --region "$REGION" \
    --query SecretString --output text 2>/dev/null)"; then
    if grep -q 'pending-confluent-api-key' <<<"$SECRET_STRING"; then
      echo "live-up: the Confluent secret still holds its deploy-time placeholder." >&2
      echo "         Run 'just bootstrap-secrets' with the real API key/secret, then retry." >&2
      exit 1
    fi
  else
    echo "live-up: warning — cannot read $SECRET_ARN to preflight it (missing" >&2
    echo "         secretsmanager:GetSecretValue?); the job will fail fast at startup if it's a placeholder." >&2
  fi
  unset SECRET_STRING
fi

SNAPSHOT_COUNT="$(aws kinesisanalyticsv2 list-application-snapshots \
  --application-name "$APP_NAME" --region "$REGION" \
  --query 'length(SnapshotSummaries)' --output text)"

if [[ "$SNAPSHOT_COUNT" != "0" ]]; then
  RESTORE_TYPE="RESTORE_FROM_LATEST_SNAPSHOT"
  echo "live-up: starting '$APP_NAME' from the latest snapshot ($SNAPSHOT_COUNT available) — no topic reprocessing."
else
  RESTORE_TYPE="SKIP_RESTORE_FROM_SNAPSHOT"
  echo "live-up: no snapshots yet — starting '$APP_NAME' fresh."
fi

# AllowNonRestoredState: an operator whose state changed shape gets a new uid and
# starts empty, where the job would otherwise refuse the snapshot.
aws kinesisanalyticsv2 start-application \
  --application-name "$APP_NAME" --region "$REGION" \
  --run-configuration "{\"FlinkRunConfiguration\":{\"AllowNonRestoredState\":true},\"ApplicationRestoreConfiguration\":{\"ApplicationRestoreType\":\"$RESTORE_TYPE\"}}" \
  >/dev/null

printf 'live-up: waiting for RUNNING'
for _ in $(seq 1 60); do
  sleep 10
  STATUS="$(aws kinesisanalyticsv2 describe-application \
    --application-name "$APP_NAME" --region "$REGION" \
    --query 'ApplicationDetail.ApplicationStatus' --output text)"
  if [[ "$STATUS" == "RUNNING" ]]; then
    printf '\n'
    echo "live-up: '$APP_NAME' is RUNNING. Reminder: ~\$5.30/day while live — 'just live-down' at trip end."
    exit 0
  fi
  printf '.'
done

printf '\n'
echo "live-up: timed out after 10 min; '$APP_NAME' is $STATUS. Check the MSF console." >&2
exit 1
