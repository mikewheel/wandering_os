#!/usr/bin/env bash
# bootstrap/set-ci-vars.sh — mirror CloudFormation stack outputs into the
# GitHub Actions repo *variables* the deploy workflows read. This is the
# "fetch the stack detail, pipe it to gh" step, done once for every variable.
#
# Idempotent and order-tolerant: any variable whose source stack/output isn't
# deployed yet is skipped (loudly), so run it after the core deploy (fills
# WOS_ARTIFACTS_BUCKET + WOS_DEPLOY_ROLE + WOS_LEDGER_TABLE) and again after the
# full backend deploy (fills WOS_API_URL / WOS_MCP_URL / the web vars).
#
#   just bootstrap-ci-vars                                   # every var that resolves
#   just bootstrap-ci-vars WOS_ARTIFACTS_BUCKET WOS_DEPLOY_ROLE   # only these
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
# shellcheck source=bootstrap/_common.sh
source bootstrap/_common.sh
require_aws
require_gh

# repo variable | stack | CloudFormation output key
mappings=(
  "WOS_DEPLOY_ROLE|WosCiStack|DeployRoleArn"
  "WOS_ARTIFACTS_BUCKET|WosCoreStack|ArtifactsBucketName"
  "WOS_LEDGER_TABLE|WosCoreStack|LedgerTableName"
  # the post-deploy smoke deletes its own archive object on cleanup (PRD §15)
  "WOS_ARCHIVE_BUCKET|WosCoreStack|ArchiveBucketName"
  "WOS_WEB_BUCKET|WosWebStack|BlogBucketName"
  "WOS_WEB_DISTRIBUTION|WosWebStack|DistributionId"
  "WOS_API_URL|WosApiStack|ApiUrl"
  # the PUBLIC CloudFront /mcp endpoint — WosMcpStack's McpUrl is the raw
  # Function URL, origin-locked to 403 anyone who isn't CloudFront
  "WOS_MCP_URL|WosWebStack|McpPublicUrl"
)

known=" WOS_DEPLOY_ROLE WOS_ARTIFACTS_BUCKET WOS_LEDGER_TABLE WOS_ARCHIVE_BUCKET WOS_WEB_BUCKET WOS_WEB_DISTRIBUTION WOS_API_URL WOS_MCP_URL "
wanted=("$@")
for v in "$@"; do
  [[ "$known" == *" $v "* ]] || wos_die "unknown variable '$v'. Known:${known%% }"
done

want() { # true when no filter given, or when $1 is in the requested subset
  [[ ${#wanted[@]} -eq 0 ]] && return 0
  local v; for v in "${wanted[@]}"; do [[ "$v" == "$1" ]] && return 0; done
  return 1
}

set_n=0; skip_n=0
for row in "${mappings[@]}"; do
  IFS='|' read -r var stack key <<<"$row"
  want "$var" || continue
  value="$(cfnout "$stack" "$key")"
  if [[ -z "$value" ]]; then
    printf 'skip  %-22s (%s.%s not deployed yet)\n' "$var" "$stack" "$key"
    skip_n=$((skip_n + 1))
    continue
  fi
  gh variable set "$var" --body "$value"
  printf 'set   %-22s = %s\n' "$var" "$value"
  set_n=$((set_n + 1))
done

echo
echo "$set_n set, $skip_n skipped."
[[ "$skip_n" -gt 0 ]] && echo "Re-run 'just bootstrap-ci-vars' after the backend deploy to fill the rest."
exit 0
