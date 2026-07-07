#!/usr/bin/env bash
# bootstrap/smoke.sh — post-deploy smoke (PRD §15): POST a fixture event, poll
# the ledger to `graphed`, assert via MCP, clean up. Resolves the API URL,
# ledger table, and MCP URL from stack outputs; needs an owner token
# (WOS_OWNER_TOKEN in the env, or you'll be prompted). `just bootstrap-smoke`.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
# shellcheck source=bootstrap/_common.sh
source bootstrap/_common.sh
require_aws

# Prefer the custom domain once §"Custom domain" is live; fall back to raw execute-api.
api_url="$(cfnout WosApiStack ApiCustomDomain)"
[[ -n "$api_url" ]] || api_url="$(cfnout WosApiStack ApiUrl)"
ledger="$(cfnout WosCoreStack LedgerTableName)"
archive="$(cfnout WosCoreStack ArchiveBucketName)"
# The PUBLIC CloudFront /mcp endpoint — WosMcpStack's McpUrl is the raw
# Function URL, origin-locked to 403 anyone who isn't CloudFront (matches
# bootstrap/set-ci-vars.sh).
mcp_url="$(cfnout WosWebStack McpPublicUrl)"

[[ -n "$api_url" ]] || wos_die "WosApiStack ApiUrl not found — deploy the backend first."
[[ -n "$ledger"  ]] || wos_die "WosCoreStack LedgerTableName not found — deploy the core stack first."
[[ -n "$archive" ]] || wos_die "WosCoreStack ArchiveBucketName not found — deploy the core stack first."

if [[ -z "${WOS_OWNER_TOKEN:-}" ]]; then
  read -rsp "Owner token: " WOS_OWNER_TOKEN </dev/tty; echo >&2
  [[ -n "$WOS_OWNER_TOKEN" ]] || wos_die "an owner token is required (mint one: just mint-token --role owner --label mike)."
fi

echo "Smoke -> $api_url"
# Run through `env` so the conditional ${mcp_url:+…} assignment is parsed at
# runtime. A bare `NAME=val cmd` prefix only works for words that *literally*
# start with NAME=; the parameter expansion starts with `$`, so bash would
# stop treating words as assignments and try to exec the expanded WOS_MCP_URL=…
# as a command. `env` parses NAME=value args itself, after expansion.
env \
  WOS_API_URL="$api_url" \
  WOS_LEDGER_TABLE="$ledger" \
  WOS_ARCHIVE_BUCKET="$archive" \
  ${mcp_url:+WOS_MCP_URL="$mcp_url"} \
  WOS_OWNER_TOKEN="$WOS_OWNER_TOKEN" \
  npm run smoke --workspace tools
