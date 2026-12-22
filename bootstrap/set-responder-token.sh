#!/usr/bin/env bash
# bootstrap/set-responder-token.sh — the @bot responder presents an owner
# bearer token to /v1/produce. Mint a dedicated one (its sha256 hash lands in
# SSM /wos/tokens so the API accepts it), store the RAW value straight into the
# WosBotStack OwnerTokenSecret, and redeploy the bot so the λ picks it up. The
# raw token is never printed — no human ever needs to hold this one.
#   just bootstrap-responder-token
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
# shellcheck source=bootstrap/_common.sh
source bootstrap/_common.sh
require_aws

arn="$(cfnout WosBotStack OwnerTokenSecretArn)"
[[ -n "$arn" ]] || wos_die "WosBotStack.OwnerTokenSecretArn not found — deploy the backend first."

echo "Minting the responder's owner token (hash -> SSM /wos/tokens)…"
mint_out="$(npx tsx tools/src/mint-token.ts --role owner --label responder)"
# mint-token prints 'token (shown once — store it now): <TOKEN>' on one line.
token="$(printf '%s\n' "$mint_out" | sed -n 's/^token (shown once[^:]*: *//p' | head -n1)"
[[ -n "$token" ]] || wos_die "couldn't parse the minted token from mint-token output."

echo "Storing it in the responder's secret + redeploying WosBotStack…"
aws secretsmanager put-secret-value --secret-id "$arn" --secret-string="$token" >/dev/null
unset token mint_out
# shellcheck disable=SC2046 # kafka_bootstrap_ctx is a space-free two-token arg
( cd infra && npx cdk deploy WosBotStack --require-approval never $(kafka_bootstrap_ctx) )

echo
echo "Responder token set. (@bot replies also need the Anthropic sign-in: docs/GETTING_STARTED.md §4.8.)"
