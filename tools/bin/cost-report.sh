#!/usr/bin/env bash
# just cost-report — last 30 days by stack tag + the two unit-economics KPIs
# (PRD §16.6 #5: $/live-trip-day and $/published-trip).
set -euo pipefail

if ! aws sts get-caller-identity > /dev/null 2>&1; then
  echo "aws CLI is not configured — run 'aws configure' (or set AWS_PROFILE) first." >&2
  exit 1
fi

END=$(date -u +%Y-%m-%d)
if date -v-30d +%Y-%m-%d > /dev/null 2>&1; then
  START=$(date -u -v-30d +%Y-%m-%d) # macOS
else
  START=$(date -u -d '30 days ago' +%Y-%m-%d) # GNU
fi

echo "== Wandering OS cost, ${START} → ${END}, grouped by stack tag =="
aws ce get-cost-and-usage \
  --time-period "Start=${START},End=${END}" \
  --granularity MONTHLY \
  --metrics UnblendedCost \
  --filter '{"Tags":{"Key":"project","Values":["wandering-os"]}}' \
  --group-by '[{"Type":"TAG","Key":"stack"}]' \
  --query 'ResultsByTime[].Groups[].[Keys[0],Metrics.UnblendedCost.Amount]' \
  --output table

echo
echo "== Untagged / whole-account for comparison =="
aws ce get-cost-and-usage \
  --time-period "Start=${START},End=${END}" \
  --granularity MONTHLY \
  --metrics UnblendedCost \
  --query 'ResultsByTime[].Total.UnblendedCost.Amount' \
  --output text

cat <<'NOTES'

== Vendor line items (paste from consoles — PRD §16.6) ==
  Confluent Cloud:  https://confluent.cloud → Billing
  Neo4j Aura:       https://console.neo4j.io → Billing
  Anthropic:        https://console.anthropic.com → Usage

== Unit-economics KPIs (PRD §16.6 #5) ==
  $/live-trip-day  = (MSF cost this month) / (live days)     [live days = count of live-up..live-down spans]
  $/published-trip = (month total) / (trips published)
  If a trip can't be published for single-digit dollars, something regressed.

== Monthly ritual checklist (first Friday, 15 min) ==
  [ ] DLT depth is zero (poison loops silently burn λ + Confluent reads)
  [ ] delete test-* graph data and CI leftovers
  [ ] eyeball presigned-bytes / data-transfer metrics
  [ ] kill any experiments left running (PRD §14)
NOTES
