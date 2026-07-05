#!/usr/bin/env bash
# bootstrap/deploy-backend.sh — deploy every remaining stack (bus, api, graph,
# mcp, bot, web, flink, dns). Needs the Confluent bootstrap server for the
# self-managed-Kafka event-source wiring; pass it with --confluent-bootstrap or
# export WOS_CONFLUENT_BOOTSTRAP. Run the JAR upload (just bootstrap-flink-jar)
# BEFORE this, or WosFlinkStack fails MSF's fileKey validation.
#   just bootstrap-deploy-backend --confluent-bootstrap pkc-xxxxx.us-east-1.aws.confluent.cloud:9092
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
# shellcheck source=bootstrap/_common.sh
source bootstrap/_common.sh
require_aws

bootstrap_server="${WOS_CONFLUENT_BOOTSTRAP:-}"
rotate_secrets=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --confluent-bootstrap)   bootstrap_server="${2:-}"; shift 2 ;;
    --confluent-bootstrap=*) bootstrap_server="${1#*=}"; shift ;;
    # Force CFN to re-resolve secret-derived λ env vars (see config.ts
    # secretsEpoch): use after changing any Secrets Manager value out-of-band.
    --rotate-secrets)        rotate_secrets=1; shift ;;
    *) wos_die "unknown argument: $1" ;;
  esac
done

# Re-running to pick up a code change? Preserve the broker already stored in SSM
# (single source of truth) so an omitted flag doesn't revert the bus to the
# signup placeholder. An explicit flag/env still overrides it — that's how you
# SET or CHANGE the broker. The flag is only required on the first deploy, before
# /wos/kafka/bootstrap exists (the placeholder value doesn't count as "stored").
if [[ -z "$bootstrap_server" ]]; then
  stored="$(kafka_bootstrap)"
  case "$stored" in ''|*pending-signup*) ;; *) bootstrap_server="$stored" ;; esac
fi

[[ -n "$bootstrap_server" ]] || wos_die "the Confluent bootstrap server is required on the first deploy.
       Pass --confluent-bootstrap pkc-….us-east-1.aws.confluent.cloud:9092
       (or export WOS_CONFLUENT_BOOTSTRAP). It's the 'bootstrap server' shown on
       the Confluent cluster's API-key screen (GETTING_STARTED -> Confluent).
       After the first deploy it's remembered in SSM /wos/kafka/bootstrap."

echo "Deploying all stacks with confluentBootstrap=${bootstrap_server}…"
echo "(If domainReady=true and the DNS delegation isn't live yet, WosDnsStack will"
echo " pause on ACM validation — add the NS record from the DNS step to unblock it.)"
# shellcheck disable=SC2046 # the epoch expansion is a space-free two-token arg
( cd infra && npx cdk deploy --all --require-approval never \
    -c "confluentBootstrap=$bootstrap_server" \
    ${rotate_secrets:+-c "secretsEpoch=$(date +%s)"} )

echo
echo "Done. Next:"
echo "  just bootstrap-ci-vars     # now fills WOS_API_URL / WOS_MCP_URL / the web vars"
echo "  just bootstrap-secrets      # Confluent / AuraDB / Anthropic secret values"
