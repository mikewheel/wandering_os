#!/usr/bin/env bash
# tools/bin/live-down.sh — stop the MSF Flink application WITH a savepoint
# (PRD §11.2, teaching note #5). A graceful (non --force) stop makes MSF take
# a snapshot first, so the next live-up restores state instead of reprocessing
# the whole topic. Back to $0/day once stopped.
set -euo pipefail

APP_NAME="${WOS_MSF_APP:-wos-stream-intelligence}"
REGION="${AWS_REGION:-us-east-1}"

if ! command -v aws >/dev/null 2>&1; then
  echo "live-down: the aws CLI is not installed." >&2
  echo "           Install it (https://docs.aws.amazon.com/cli/) and run 'aws configure'." >&2
  exit 1
fi

if ! aws sts get-caller-identity --region "$REGION" >/dev/null 2>&1; then
  echo "live-down: the aws CLI has no working credentials for region $REGION." >&2
  echo "           Run 'aws configure' (or set AWS_PROFILE / SSO login) and retry." >&2
  exit 1
fi

STATUS="$(aws kinesisanalyticsv2 describe-application \
  --application-name "$APP_NAME" --region "$REGION" \
  --query 'ApplicationDetail.ApplicationStatus' --output text 2>/dev/null || true)"

if [[ -z "$STATUS" || "$STATUS" == "None" ]]; then
  echo "live-down: MSF application '$APP_NAME' not found in $REGION." >&2
  echo "           Check WOS_MSF_APP or deploy it first (see flink/README.md)." >&2
  exit 1
fi

case "$STATUS" in
  READY)
    echo "live-down: '$APP_NAME' is already stopped — \$0/day."
    exit 0
    ;;
  RUNNING) ;;
  *)
    echo "live-down: '$APP_NAME' is in state $STATUS — wait until it settles, then retry." >&2
    exit 1
    ;;
esac

echo "live-down: gracefully stopping '$APP_NAME' (MSF snapshots state before stopping)…"
aws kinesisanalyticsv2 stop-application \
  --application-name "$APP_NAME" --region "$REGION" --no-force \
  >/dev/null

printf 'live-down: waiting for READY (savepoint can take a couple of minutes)'
for _ in $(seq 1 90); do
  sleep 10
  STATUS="$(aws kinesisanalyticsv2 describe-application \
    --application-name "$APP_NAME" --region "$REGION" \
    --query 'ApplicationDetail.ApplicationStatus' --output text)"
  if [[ "$STATUS" == "READY" ]]; then
    printf '\n'
    LATEST="$(aws kinesisanalyticsv2 list-application-snapshots \
      --application-name "$APP_NAME" --region "$REGION" \
      --query 'SnapshotSummaries[-1].[SnapshotName,SnapshotStatus]' --output text 2>/dev/null || true)"
    echo "live-down: '$APP_NAME' stopped. Latest snapshot: ${LATEST:-none}."
    echo "live-down: back to \$0/day. Next 'just live-up' restores from this savepoint."
    exit 0
  fi
  printf '.'
done

printf '\n'
echo "live-down: timed out after 15 min; '$APP_NAME' is $STATUS. Check the MSF console." >&2
exit 1
