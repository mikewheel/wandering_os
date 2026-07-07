#!/usr/bin/env bash
# tools/bin/live-smoke.sh — end-to-end smoke test of the on-demand live-mode
# flow (PRD §11.2): start the MSF Flink job, confirm it comes up HEALTHY (not
# crash-looping), then gracefully stop it (savepoint) back to READY. Proves
# live-up + live-down still work together. A run costs a few minutes of the
# 2-KPU floor (~$0.05).
#
# SAFETY MODEL (there is no dev/prod split yet — this hits the real app):
#   • Runs ONLY when the app is READY (stopped). If it is already up — a live
#     trip, a deploy, or any transitional state — the smoke ABORTS untouched
#     (exit 0), so it can never stop someone's real session.
#   • It owns the whole up→down cycle and force-stops on ANY failure, so a
#     broken run never leaves KPUs billing.
set -euo pipefail

APP_NAME="${WOS_MSF_APP:-wos-stream-intelligence}"
REGION="${AWS_REGION:-us-east-1}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HEALTH_WAIT="${WOS_SMOKE_HEALTH_WAIT:-90}" # seconds to let a crash loop reveal itself

if ! command -v aws >/dev/null 2>&1; then
  echo "live-smoke: the aws CLI is not installed." >&2
  exit 1
fi
if ! aws sts get-caller-identity --region "$REGION" >/dev/null 2>&1; then
  echo "live-smoke: no working AWS credentials for $REGION (configure OIDC / AWS_PROFILE)." >&2
  exit 1
fi

status() {
  aws kinesisanalyticsv2 describe-application --application-name "$APP_NAME" \
    --region "$REGION" --query 'ApplicationDetail.ApplicationStatus' --output text 2>/dev/null || echo UNKNOWN
}

S="$(status)"
if [[ "$S" != "READY" ]]; then
  echo "live-smoke: '$APP_NAME' is $S, not READY — aborting untouched. A live session or a"
  echo "            deploy may be in progress, and there is no dev/prod split yet, so the smoke"
  echo "            never disturbs a running app. Re-run once it is stopped."
  exit 0
fi

# From here the app is READY and we own the cycle. Guarantee it ends stopped even
# if a step fails — a smoke run must never leave KPUs billing.
cleanup() {
  local s
  s="$(status)"
  if [[ "$s" != "READY" && "$s" != "STOPPING" ]]; then
    echo "live-smoke: cleanup — force-stopping '$APP_NAME' (was $s) so nothing keeps billing." >&2
    aws kinesisanalyticsv2 stop-application --application-name "$APP_NAME" \
      --region "$REGION" --force >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

echo "live-smoke: === live-up (start + wait for RUNNING) ==="
"$HERE/live-up.sh"

echo "live-smoke: letting the job run ${HEALTH_WAIT}s so a crash loop would show…"
sleep "$HEALTH_WAIT"

# The stale-jar/PLAINTEXT incident reached RUNNING and then restarted ~1/min.
# fullRestarts must be 0. CloudWatch can lag (no datapoint yet) — only a POSITIVE
# count fails here; missing data falls through to the graceful stop below, which
# itself cannot snapshot a crash-looping job and so fails the run anyway.
NOW="$(date -u +%s)"
RESTARTS="$(aws cloudwatch get-metric-statistics --namespace AWS/KinesisAnalytics \
  --metric-name fullRestarts --dimensions Name=Application,Value="$APP_NAME" \
  --start-time "$((NOW - 360))" --end-time "$NOW" --period 60 --statistics Maximum \
  --region "$REGION" --query 'sort_by(Datapoints,&Timestamp)[-1].Maximum' --output text 2>/dev/null || echo None)"
echo "live-smoke: fullRestarts(recent max)=$RESTARTS"
case "$RESTARTS" in
  None | 0 | 0.0) : ;; # zero, or not yet reported — graceful stop is the backstop
  *)
    echo "live-smoke: FAIL — the job restarted ($RESTARTS) after coming up: it is crash-looping" >&2
    echo "            (e.g. it cannot reach Confluent). Check the MSF logs and the flink deploy." >&2
    exit 1
    ;;
esac

echo "live-smoke: === live-down (graceful stop + savepoint) ==="
# A graceful stop snapshots first, which MSF can do only for a healthy job — so a
# clean live-down doubles as proof the job was not crash-looping.
"$HERE/live-down.sh"

FINAL="$(status)"
if [[ "$FINAL" != "READY" ]]; then
  echo "live-smoke: FAIL — expected READY after live-down, got $FINAL." >&2
  exit 1
fi

trap - EXIT
echo "live-smoke: PASS — live-up → healthy → graceful live-down, back to READY (\$0/day)."
